#!/usr/bin/env node

import { execFile } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { resolveRepoRoot } from "../src/repo-root.mjs"
import { getConfig } from "../src/core/config.mjs"

const execFileAsync = promisify(execFile)
const root = resolveRepoRoot(import.meta.url)
const apply = process.argv.includes("--apply")
if (process.argv.length !== (apply ? 3 : 2) || (process.argv[2] && process.argv[2] !== "--apply")) {
  console.error("Usage: bootstrap-baseline-commit.mjs [--apply]")
  process.exit(2)
}

async function git(args, env = getConfig().environment) {
  try {
    return await execFileAsync("git", args, {
      cwd: root,
      env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch (error) {
    throw new Error(error.stderr?.trim() || error.message || `git ${args[0]} failed`)
  }
}

async function main() {
  const branch = (await git(["branch", "--show-current"])).stdout.trim()
  if (branch !== "main") throw new Error(`baseline commit requires main; found ${branch || "detached HEAD"}`)

  const indexDirectory = await mkdtemp(join(tmpdir(), "qa-dashboard-baseline-index-"))
  const indexPath = join(indexDirectory, "index")
  try {
    const env = { ...getConfig().environment, GIT_INDEX_FILE: indexPath }
    await git(["read-tree", "HEAD"], env)
    await git(["add", "-A"], env)
    const names = (await git(["diff", "--cached", "--name-only", "-z"], env)).stdout.split("\0").filter(Boolean)
    if (!names.length) throw new Error("no working-tree changes to commit")
    if (!apply) {
      process.stdout.write(`${JSON.stringify({ mode: "preview", branch, files: names })}\n`)
      return
    }
  } finally {
    await rm(indexDirectory, { recursive: true, force: true })
  }

  await git(["add", "-A"])
  const staged = (await git(["diff", "--cached", "--name-only", "-z"])).stdout.split("\0").filter(Boolean)
  if (!staged.length) throw new Error("no staged files to commit")
  await git(["commit", "-m", "chore: bootstrap dashboard baseline"])
  const commit = (await git(["rev-parse", "HEAD"])).stdout.trim()
  process.stdout.write(`${JSON.stringify({ mode: "applied", branch, commit, files: staged })}\n`)
}

main().catch((error) => {
  console.error(error.message || String(error))
  process.exitCode = 1
})
