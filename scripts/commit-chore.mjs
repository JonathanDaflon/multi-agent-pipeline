#!/usr/bin/env node

import { execFile } from "node:child_process"
import { realpath } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"

import { createHerdr } from "../src/herdr/herdr.mjs"
import { choreOwner } from "../src/helper-loop.mjs"
import { readChoreRecords, readProgressEvents } from "../src/progress-board.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { getConfig } from "../src/core/config.mjs"
import { isProtectedPane } from "../src/core/protected-pane.mjs"

const execFileAsync = promisify(execFile)
const root = resolveRepoRoot(import.meta.url)
const herdrBin = getConfig().environment.HERDR_BIN_PATH
const args = process.argv.slice(2)
const slug = args.shift()
let agentName = null
while (args.length) {
  const flag = args.shift()
  if (flag !== "--agent" || agentName || !args.length) {
    console.error("Usage: commit-chore.mjs <slug> --agent <name>")
    process.exit(2)
  }
  agentName = args.shift()
}

function inside(parent, child) {
  const path = relative(parent, child)
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path))
}

async function git(cwd, gitArgs) {
  try {
    return await execFileAsync("git", gitArgs, { cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })
  } catch (error) {
    throw new Error(error.stderr?.trim() || error.message || `git ${gitArgs[0]} failed`)
  }
}

try {
  if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || !agentName) {
    throw new Error("Usage: commit-chore.mjs <slug> --agent <name>")
  }
  if (!/^[A-Za-z0-9][\w.-]{0,63}$/.test(agentName)) throw new Error("invalid agent name")
  const chores = await readChoreRecords(join(root, "chores", "wip"))
  const chore = chores.find((item) => item.slug === slug)
  if (!chore) throw new Error(`chore not found: ${slug}`)
  // A rework commits from changes_requested; the submit step moves it back to needs_review.
  if (!["in_progress", "changes_requested"].includes(chore.status)) {
    throw new Error(`chore ${slug} must be in_progress or changes_requested before commit`)
  }
  const events = await readProgressEvents(join(root, "chores", "events.jsonl"))
  const owner = choreOwner(events, slug)
  if (owner !== agentName) throw new Error(`agent ${agentName} does not own chore ${slug}`)
  if (chore.worktree_mode !== "branch") throw new Error(`chore ${slug} has no chore branch; do not commit a baseline worktree`)
  if (!chore.worktree || !isAbsolute(chore.worktree)) throw new Error(`chore ${slug} has no absolute worktree path`)
  const mainRoot = await realpath(root)
  const worktree = await realpath(chore.worktree)
  if (inside(mainRoot, worktree)) throw new Error("refusing to commit from the main repository")

  const worktreeRoot = await realpath((await git(worktree, ["rev-parse", "--show-toplevel"])).stdout.trim())
  if (worktreeRoot !== worktree) throw new Error("chore worktree root does not match its repository")
  const listedWorktrees = (await git(mainRoot, ["worktree", "list", "--porcelain"])).stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => resolve(line.slice("worktree ".length)))
  const registeredWorktrees = await Promise.all(listedWorktrees.map(async (path) => {
    try { return await realpath(path) } catch { return path }
  }))
  if (!registeredWorktrees.includes(worktree)) throw new Error("chore worktree is not registered with the main repository")
  const currentBranch = (await git(worktree, ["branch", "--show-current"])).stdout.trim()
  const expectedBranch = chore.branch || `chore/${slug}`
  if (currentBranch === "main" || currentBranch !== expectedBranch) {
    throw new Error(`refusing to commit: expected ${expectedBranch}, found ${currentBranch || "detached HEAD"}`)
  }

  const agents = await createHerdr({ bin: herdrBin, cwd: mainRoot }).list()
  const agent = agents.find((item) => item.name === agentName)
  if (!agent) throw new Error(`agent is not visible in Herdr: ${agentName}`)
  if (isProtectedPane(agent.pane_id)) throw new Error(`refusing to commit work from protected pane ${agent.pane_id}`)
  const rawKind = agent.agent || agent.kind || agent.runtime || agent.profile
  const kind = String(rawKind || "").startsWith("claude-") ? "claude" : rawKind
  if (!new Set(["opencode", "claude"]).has(kind)) throw new Error(`unsupported agent kind: ${kind || "unknown"}`)

  const choreRecord = `chores/wip/${slug}/chore.yaml`
  const alreadyStaged = (await git(worktree, ["diff", "--cached", "--name-only"])).stdout
    .split(/\r?\n/).includes(choreRecord)
  if (alreadyStaged) throw new Error("refusing to commit a staged chore record")
  await git(worktree, ["add", "-A", "--", ".", `:(exclude)${choreRecord}`])
  const staged = (await git(worktree, ["diff", "--cached", "--name-only"])).stdout.trim()
  if (!staged) throw new Error("no chore source changes to commit")

  const commitArgs = ["commit", "-m", `chore(${slug}): implement chore`]
  if (kind === "claude") commitArgs.push("-m", "Co-Authored-By: Claude <noreply@anthropic.com>")
  await git(worktree, commitArgs)
  const commit = (await git(worktree, ["rev-parse", "HEAD"])).stdout.trim()
  process.stdout.write(`${JSON.stringify({ slug, branch: currentBranch, commit, agent: agentName, kind })}\n`)
} catch (error) {
  console.error(error.message || String(error))
  process.exitCode = 1
}
