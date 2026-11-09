import { execFile } from "node:child_process"
import { lstat, open, readFile, realpath, rm } from "node:fs/promises"
import { promisify } from "node:util"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { choreSubmitter, setChoreStatus } from "../chore-status.mjs"
import { validateAgentName } from "../helper-loop.mjs"
import {
  clearChoreWorktreeMetadata,
  filesChangedSince,
  filesWithConflictMarkers,
  hasUncommittedSourceChanges,
  mergeBaselineChoreWorktree,
  mergeChoreWorktree,
  unmergedFiles,
  worktreeFilesTree,
} from "../chore-worktrees.mjs"
import { fieldValue, readChoreRecordText, setFields, writeChoreRecord } from "../core/chore-record.mjs"
import { readChoreRecords, readProgressEvents } from "../progress-board.mjs"
import { snapshotMain } from "../main-snapshot.mjs"
import { appendProgressEvent } from "../progress-events.mjs"
import { getConfig } from "../core/config.mjs"

const execFileAsync = promisify(execFile)
const MERGE_WAITING_LOG_INTERVAL_MS = 60 * 60_000
// Merges with main per chore before it blocks on the task master.
const MAX_MAIN_MERGES = 2

function processAlive(pid) {
  try { process.kill(pid, 0); return true }
  catch (error) { return error.code === "EPERM" }
}

// One merge lock protects the watcher queue and explicit user invocations.
export async function withMergeLock(repoRoot, run) {
  const lockPath = join(repoRoot, "chores", ".merge.lock")
  let handle
  for (let attempt = 0; !handle; attempt += 1) {
    try { handle = await open(lockPath, "wx", 0o600) }
    catch (error) {
      if (error.code !== "EEXIST" || attempt > 0) {
        throw error.code === "EEXIST" ? new Error("merge lock is held by another process") : error
      }
      const holder = Number.parseInt(await readFile(lockPath, "utf8").catch(() => ""), 10)
      if (Number.isInteger(holder) && holder > 0 && processAlive(holder)) throw new Error(`merge lock is held by pid ${holder}`)
      await rm(lockPath, { force: true })
    }
  }
  try {
    await handle.writeFile(String(process.pid))
    await handle.close()
    return await run()
  } finally {
    await rm(lockPath, { force: true })
  }
}

async function git(repoRoot, args) {
  try {
    return await execFileAsync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch (error) {
    throw new Error(error.stderr?.trim() || error.message || `git ${args[0]} failed`)
  }
}

async function runCheck(cwd, script) {
  await execFileAsync(getConfig().environment.NPM_BIN, ["run", script], {
    cwd,
    encoding: "utf8",
    timeout: 15 * 60_000,
    maxBuffer: 16 * 1024 * 1024,
  })
}

async function registeredWorktrees(repoRoot) {
  const { stdout } = await git(repoRoot, ["worktree", "list", "--porcelain"])
  return Promise.all(stdout.split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => resolve(line.slice("worktree ".length)))
    .map(async (path) => { try { return await realpath(path) } catch { return path } }))
}

async function abortMerge(repoRoot) {
  try {
    await git(repoRoot, ["rev-parse", "--verify", "MERGE_HEAD"])
    await git(repoRoot, ["merge", "--abort"])
  } catch {}
}

async function branchIsMerged(repoRoot, branch) {
  try {
    await execFileAsync("git", ["merge-base", "--is-ancestor", branch, "main"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 15_000,
    })
    return true
  } catch (error) {
    if (error.code === 1) return false
    throw new Error(error.stderr?.trim() || error.message || "could not check whether the chore branch is merged")
  }
}

async function cleanupMergedBranch(repoRoot, chore) {
  const expectedBranch = `chore/${chore.slug}`
  if (chore.branch !== expectedBranch) throw new Error("recorded branch does not match chore slug")
  if (!chore.worktree || !isAbsolute(chore.worktree)) throw new Error("recorded worktree path is not absolute")
  const root = await realpath(repoRoot)
  const recordedWorktree = resolve(chore.worktree)
  let worktree = recordedWorktree
  try { worktree = await realpath(recordedWorktree) }
  catch (error) { if (error.code !== "ENOENT") throw error }
  const rel = relative(root, worktree)
  const insideMainRepo = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  if (insideMainRepo) throw new Error("refusing to remove a worktree inside the main repository")

  const registered = await registeredWorktrees(repoRoot)
  const isRegistered = registered.includes(worktree) || registered.includes(recordedWorktree)
  let worktreeExists = true
  try { await lstat(recordedWorktree) }
  catch (error) { if (error.code === "ENOENT") worktreeExists = false; else throw error }
  if (isRegistered && worktreeExists) {
    const currentBranch = (await git(worktree, ["branch", "--show-current"])).stdout.trim()
    if (currentBranch !== expectedBranch) throw new Error(`recorded worktree is on ${currentBranch || "detached HEAD"}, not ${expectedBranch}`)
    await git(repoRoot, ["worktree", "remove", "--force", worktree])
  } else if (worktreeExists) {
    throw new Error("recorded worktree is not registered with Git")
  }

  const branch = (await git(repoRoot, ["branch", "--list", expectedBranch])).stdout.trim()
  if (branch) {
    if (!await branchIsMerged(repoRoot, expectedBranch)) throw new Error("refusing to delete a branch that is not merged into main")
    await git(repoRoot, ["branch", "-d", expectedBranch])
  }
  await clearChoreWorktreeMetadata({ repoRoot, slug: chore.slug, expectedWorktree: chore.worktree })
}

async function blockChore(repoRoot, chore, agentName, reason) {
  await setChoreStatus({
    repoRoot,
    slug: chore.slug,
    status: "blocked",
    waitingOn: "task-master",
    agent: agentName,
    reason,
  })
  return { slug: chore.slug, status: "blocked", waiting_on: "task-master", reason }
}

// Commits chore records on main. The queue already holds the merge lock, which the watcher's own record
// commit needs, so this commits the records directly. Only chores/wip paths are committed.
async function commitHeldChoreRecords(repoRoot) {
  const { stdout } = await git(repoRoot, ["status", "--porcelain=v1", "--untracked-files=all", "--", "chores/wip"])
  if (!stdout.trim()) return
  await git(repoRoot, ["add", "--all", "--", "chores/wip"])
  const staged = (await git(repoRoot, ["diff", "--cached", "--name-only", "--", "chores/wip"])).stdout.trim()
  if (!staged) return
  await git(repoRoot, ["commit", "-q", "-m", "chore: commit chore records", "--", "chores/wip"])
}

function rebaseResolve(chore, conflicted) {
  return {
    slug: chore.slug,
    status: "rebase_resolve",
    conflicted,
    check: `cd "${chore.worktree}" && npm run check && npm test`,
  }
}

async function recordRebase(repoRoot, slug, fields) {
  const chorePath = join(repoRoot, "chores", "wip", slug, "chore.yaml")
  await writeChoreRecord(chorePath, setFields(await readChoreRecordText(chorePath), fields))
}

// Completes the merge a chore worktree is holding once its markers are gone. With no merge in progress
// there is nothing to complete.
async function commitResolvedMerge(worktree) {
  try { await git(worktree, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]) }
  catch { return }
  // Files a helper added while resolving are part of the resolution, so they are staged too.
  await git(worktree, ["add", "-A"])
  await git(worktree, ["commit", "--no-edit"])
}

// Merges main into the chore branch inside its worktree, as a helper does before submitting. A clean
// merge commits by itself. A conflict leaves the markers in the worktree for a helper; main is not touched.
async function mergeMainIntoChore({ repoRoot, chore, agentName, worktree }) {
  const chorePath = join(repoRoot, "chores", "wip", chore.slug, "chore.yaml")
  const attempts = Number(fieldValue(await readChoreRecordText(chorePath), "rebase_attempts") || 0)
  if (attempts >= MAX_MAIN_MERGES) {
    return { result: await blockChore(repoRoot, chore, agentName, `merge conflict with main after ${attempts} merges; worktree kept`) }
  }
  // The worktree's copy of its own chore record is the dashboard's: local edits there are dropped so
  // main's record can merge in.
  await git(worktree, ["checkout", "--", "chores/wip"]).catch(() => {})
  try {
    await git(worktree, ["merge", "--no-edit", "main"])
    return { merged: true }
  } catch {}
  const unmerged = await unmergedFiles(worktree)
  if (!unmerged.length) {
    await abortMerge(worktree)
    return { result: await blockChore(repoRoot, chore, agentName, "git merge main failed in chore worktree; worktree kept") }
  }
  // Chore records belong to the dashboard: keep the branch's copy, never a merged one.
  for (const file of unmerged.filter((path) => path.startsWith("chores/wip/"))) {
    await git(worktree, ["checkout", "--ours", "--", file])
    await git(worktree, ["add", "--", file])
  }
  const conflicted = unmerged.filter((path) => !path.startsWith("chores/wip/"))
  if (!conflicted.length) {
    await commitResolvedMerge(worktree)
    return { merged: true }
  }
  await recordRebase(repoRoot, chore.slug, {
    rebase_attempts: String(attempts + 1),
    rebase_conflicts: conflicted.join(","),
    rebase_tree: await worktreeFilesTree(worktree),
  })
  return { result: rebaseResolve(chore, conflicted) }
}

async function logMergeWaiting({ repoRoot, chore, agentName, events, now }) {
  const previous = [...events].reverse().find((event) => event.event_type === "progress"
    && event.item_type === "chore" && event.item_id === chore.slug && event.title === "merge_waiting")
  const previousAt = Date.parse(previous?.timestamp || previous?.updated_at || "")
  if (Number.isFinite(previousAt) && now - previousAt < MERGE_WAITING_LOG_INTERVAL_MS) return null
  const event = await appendProgressEvent({
    event_type: "progress",
    item_type: "chore",
    item_id: chore.slug,
    work_id: chore.slug,
    work_type: "chore",
    source_agent: agentName,
    source: "merge-queue",
    title: "merge_waiting",
    status: "reviewed",
    summary: "main dirty",
  }, { eventPath: join(repoRoot, "chores", "events.jsonl"), now: new Date(now) })
  events.push(event)
  return event
}

async function mergeOne({ repoRoot, chore, events, agentName, now, mainMerged = false }) {
  const mode = chore.worktree_mode === "branch" ? "branch" : "baseline"
  if (chore.status === "done" && mode === "branch") {
    try {
      await cleanupMergedBranch(repoRoot, chore)
      return { slug: chore.slug, status: "done", branch: chore.branch, cleanup_warning: null }
    } catch {
      return { slug: chore.slug, status: "done", branch: chore.branch, cleanup_warning: "worktree or branch cleanup needs attention" }
    }
  }
  if (choreSubmitter(events, chore.slug) === agentName) {
    throw new Error(`agent ${agentName} submitted ${chore.slug} and cannot merge it`)
  }
  if (!chore.worktree) return blockChore(repoRoot, chore, agentName, "reviewed chore has no worktree")
  const mainBranch = (await git(repoRoot, ["branch", "--show-current"])).stdout.trim()
  if (mainBranch !== "main") return blockChore(repoRoot, chore, agentName, `merge queue requires main; found ${mainBranch || "detached HEAD"}`)
  if (await hasUncommittedSourceChanges(repoRoot)) {
    try { await logMergeWaiting({ repoRoot, chore, agentName, events, now }) } catch {}
    return { slug: chore.slug, status: "reviewed", waiting_on: "main dirty", reason: "main dirty" }
  }

  if (mode === "baseline") {
    try {
      return await mergeBaselineChoreWorktree({ repoRoot, slug: chore.slug, agentName, remove: true })
    } catch {
      return blockChore(repoRoot, chore, agentName, "baseline merge failed; worktree kept")
    }
  }
  if (!chore.branch) return blockChore(repoRoot, chore, agentName, "reviewed branch chore has no branch")

  let worktree
  try { worktree = await realpath(chore.worktree) }
  catch { return blockChore(repoRoot, chore, agentName, "chore worktree is missing") }
  if (!(await registeredWorktrees(repoRoot)).includes(worktree)) {
    return blockChore(repoRoot, chore, agentName, "chore worktree is not registered with Git")
  }
  const worktreeBranch = (await git(worktree, ["branch", "--show-current"])).stdout.trim()
  if (worktreeBranch !== chore.branch || worktreeBranch !== `chore/${chore.slug}`) {
    return blockChore(repoRoot, chore, agentName, `chore worktree is on ${worktreeBranch || "detached HEAD"}, not ${chore.branch}`)
  }

  // A chore whose merge with main left markers resumes here: the helper resolves them, then the queue
  // completes the merge commit, checks the edits stayed inside the conflicts, and verifies the worktree.
  const conflicted = chore.rebase_conflicts ? chore.rebase_conflicts.split(",") : []
  if (conflicted.length) {
    const pending = await filesWithConflictMarkers(worktree, conflicted)
    if (pending.length) return rebaseResolve(chore, pending)
    await commitResolvedMerge(worktree)
    const edited = await filesChangedSince(worktree, chore.rebase_tree)
    if (edited.some((file) => !conflicted.includes(file))) {
      await recordRebase(repoRoot, chore.slug, { rebase_conflicts: null, rebase_tree: null })
      await setChoreStatus({ repoRoot, slug: chore.slug, status: "needs_review", agent: agentName })
      return { slug: chore.slug, status: "needs_review", reason: "resolve edited files outside the conflicts", files: edited }
    }
    for (const script of ["check", "test"]) {
      try { await runCheck(worktree, script) }
      catch { return blockChore(repoRoot, chore, agentName, `npm run ${script} failed in worktree after resolve; conflicted: ${conflicted.join(", ")}`) }
    }
    await recordRebase(repoRoot, chore.slug, { rebase_conflicts: null, rebase_tree: null })
  }

  const alreadyMerged = await branchIsMerged(repoRoot, chore.branch)
  if (!alreadyMerged) {
    await commitHeldChoreRecords(repoRoot)
    try {
      await git(repoRoot, ["merge", "--no-ff", "--no-commit", chore.branch])
    } catch {
      await abortMerge(repoRoot)
      if (mainMerged) return blockChore(repoRoot, chore, agentName, "merge conflict after merging main; worktree kept")
      const next = await mergeMainIntoChore({ repoRoot, chore, agentName, worktree })
      if (next.result) return next.result
      return mergeOne({ repoRoot, chore: { ...chore, rebase_conflicts: null }, events, agentName, now, mainMerged: true })
    }
  }

  for (const script of ["check", "test"]) {
    try { await runCheck(repoRoot, script) }
    catch {
      await abortMerge(repoRoot)
      return blockChore(repoRoot, chore, agentName, `npm run ${script} failed on main; branch and worktree kept`)
    }
  }

  if (!alreadyMerged) {
    try { await git(repoRoot, ["commit", "--no-edit"]) }
    catch {
      await abortMerge(repoRoot)
      return blockChore(repoRoot, chore, agentName, "could not create merge commit; branch and worktree kept")
    }
  }

  await setChoreStatus({ repoRoot, slug: chore.slug, status: "done", agent: agentName })
  let cleanupWarning = null
  try {
    await cleanupMergedBranch(repoRoot, chore)
  } catch {
    cleanupWarning = "merge succeeded; worktree or branch cleanup needs attention"
  }
  return { slug: chore.slug, status: "done", branch: chore.branch, cleanup_warning: cleanupWarning }
}

export async function mergeReviewedQueue({ repoRoot, agentName, slug = null, snapshot = snapshotMain, now = Date.now() } = {}) {
  validateAgentName(agentName)
  const root = await realpath(resolve(repoRoot))
  return withMergeLock(root, async () => {
    const [chores, events] = await Promise.all([
      readChoreRecords(join(root, "chores", "wip")),
      readProgressEvents(join(root, "chores", "events.jsonl")),
    ])
    const pending = chores.filter((chore) => ((chore.status === "reviewed" && chore.worktree)
      || (chore.status === "done" && chore.worktree_mode === "branch" && chore.branch && chore.worktree))
      && (!slug || chore.slug === slug))
      .sort((left, right) => String(left.created_at || "").localeCompare(String(right.created_at || ""))
        || left.slug.localeCompare(right.slug))
    if (slug && !pending.some((chore) => chore.slug === slug)) {
      throw new Error(`chore ${slug} is not eligible for the merge queue`)
    }
    if (!pending.length) return { merged: 0, results: [] }

    const mainDirty = await hasUncommittedSourceChanges(root)
    if (pending.some((chore) => chore.status === "reviewed") && !mainDirty) await snapshot({ repoRoot: root })
    const results = []
    for (const chore of pending) {
      const result = await mergeOne({ repoRoot: root, chore, events, agentName, now: typeof now === "function" ? now() : Number(now) })
      results.push(result)
      if (["blocked", "rebase_resolve"].includes(result.status) || result.waiting_on === "main dirty") break
    }
    return { merged: results.filter((result) => result.status === "done").length, results }
  })
}
