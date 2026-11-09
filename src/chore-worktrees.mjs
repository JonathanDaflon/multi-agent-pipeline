import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { tmpdir } from "node:os"
import { randomUUID } from "node:crypto"
import { fieldValue, parseChoreRecord, readChoreRecordText, setFields, writeChoreRecord } from "./core/chore-record.mjs"
import { choreSubmitter, setChoreStatus } from "./chore-status.mjs"
import { readProgressEvents } from "./progress-board.mjs"
import { getConfig } from "./core/config.mjs"

const execFileAsync = promisify(execFile)
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const GIT_BUFFER_LIMIT = 64 * 1024 * 1024

async function git(cwd, args, options = {}) {
  try {
    return await execFileAsync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: GIT_BUFFER_LIMIT,
      ...options,
    })
  } catch (error) {
    const detail = error.stderr?.trim() || error.message || String(error)
    throw new Error(`git ${args[0]} failed: ${detail}`)
  }
}

function validateSlug(slug) {
  if (typeof slug !== "string" || slug.length > 64 || !SLUG.test(slug)) {
    throw new Error("invalid chore slug")
  }
}

function inside(parent, child) {
  const rel = relative(parent, child)
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
}

function assertRepoRelative(root, path) {
  const absolute = resolve(root, path)
  if (!inside(root, absolute)) throw new Error(`untracked path escapes the repository: ${path}`)
  return absolute
}

async function copyUntrackedFiles(repoRoot, worktreePath) {
  const { stdout } = await git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"])
  for (const entry of stdout.split("\0").filter(Boolean)) {
    const source = assertRepoRelative(repoRoot, entry)
    const destination = assertRepoRelative(worktreePath, entry)
    await mkdir(dirname(destination), { recursive: true })
    await cp(source, destination, { recursive: true, force: false, dereference: false, preserveTimestamps: true })
  }
}

export async function hasUncommittedSourceChanges(repoRoot) {
  return (await statusPaths(repoRoot)).some((path) => !isChoreWipPath(path))
}

async function statusPaths(repoRoot) {
  const { stdout } = await git(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])
  const entries = stdout.split("\0").filter(Boolean)
  const paths = []
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    const code = entry.slice(0, 2)
    paths.push(entry.slice(3))
    if (/[RC]/.test(code)) {
      paths.push(entries[index + 1] || "")
      index += 1
    }
  }
  return paths
}

function isChoreWipPath(path) {
  return path === "chores/wip" || path.startsWith("chores/wip/")
}

async function assertBaselineMergeClean(repoRoot, slug) {
  const unrelated = (await statusPaths(repoRoot)).filter((path) => !isChoreWipPath(path))
  if (unrelated.length) {
    throw new Error(`main has unrelated uncommitted changes; baseline merge refused: ${unrelated.slice(0, 5).join(", ")}`)
  }
}

async function snapshotRepoFiles(repoRoot, paths = []) {
  const snapshots = new Map()
  for (const path of paths) {
    const target = assertRepoRelative(repoRoot, path)
    try {
      const info = await lstat(target)
      if (info.isSymbolicLink() || !info.isFile()) throw new Error(`cannot safely restore baseline path: ${path}`)
      snapshots.set(path, { exists: true, contents: await readFile(target), mode: info.mode & 0o777 })
    } catch (error) {
      if (error.code === "ENOENT") snapshots.set(path, { exists: false })
      else throw error
    }
  }
  return snapshots
}

async function restoreRepoFiles(repoRoot, before, after) {
  for (const [path, snapshot] of before) {
    const target = assertRepoRelative(repoRoot, path)
    const expected = after.get(path)
    try {
      const info = await lstat(target)
      if (!expected?.exists || info.isSymbolicLink() || !info.isFile()) return false
      const current = await readFile(target)
      if (!current.equals(expected.contents)) return false
    } catch (error) {
      if (error.code !== "ENOENT" || expected?.exists) return false
    }
    if (!snapshot.exists) {
      await rm(target, { force: true })
    } else {
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, snapshot.contents, { mode: snapshot.mode })
    }
  }
  return true
}

async function runBaselineCheck(repoRoot, script) {
  await execFileAsync(getConfig().environment.NPM_BIN, ["run", script], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 15 * 60_000,
    maxBuffer: 16 * 1024 * 1024,
  })
}

// Files in a worktree that still hold git merge-file conflict markers.
export async function filesWithConflictMarkers(worktreePath, files) {
  const pending = []
  for (const file of files) {
    let text
    try { text = await readFile(join(worktreePath, file), "utf8") }
    catch { continue }
    if (/^<{7} /m.test(text)) pending.push(file)
  }
  return pending
}

// Paths the merge in a worktree left unmerged.
export async function unmergedFiles(worktreePath) {
  const { stdout } = await git(worktreePath, ["diff", "--name-only", "--diff-filter=U", "-z"])
  return stdout.split("\0").filter(Boolean)
}

// The worktree's files as they are now, markers included, as a tree object. A merge in progress
// has no index, so the tree is built from HEAD plus the working files in a temporary index.
export async function worktreeFilesTree(worktreePath) {
  const indexDir = await mkdtemp(join(tmpdir(), "qa-chore-tree-index-"))
  const env = { ...getConfig().environment, GIT_INDEX_FILE: join(indexDir, "index") }
  try {
    await git(worktreePath, ["read-tree", "HEAD"], { env })
    await git(worktreePath, ["add", "-A"], { env })
    const { stdout } = await git(worktreePath, ["write-tree"], { env })
    return stdout.trim()
  } finally {
    await rm(indexDir, { recursive: true, force: true })
  }
}

// Files that differ between a recorded tree and the worktree's HEAD.
export async function filesChangedSince(worktreePath, tree) {
  const { stdout } = await git(worktreePath, ["diff", "--name-only", "-z", "--no-renames", tree, "HEAD"])
  return stdout.split("\0").filter(Boolean)
}

export async function clearChoreWorktreeMetadata({ repoRoot, slug, expectedWorktree } = {}) {
  const path = join(resolve(repoRoot), "chores", "wip", slug, "chore.yaml")
  const text = await readChoreRecordText(path)
  const currentWorktree = fieldValue(text, "worktree")
  if (expectedWorktree && (!currentWorktree || resolve(currentWorktree) !== resolve(expectedWorktree))) {
    throw new Error(`chore ${slug} worktree path changed`)
  }
  await writeChoreRecord(path, setFields(text, {
    worktree: null,
    worktree_mode: null,
    branch: null,
    worktree_baseline: null,
  }))
}

async function symlinkNodeModules(repoRoot, worktreePath) {
  const targetModules = join(worktreePath, "node_modules")
  try {
    await lstat(targetModules)
    throw new Error("node_modules already exists in the worktree")
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  try {
    await symlink(await realpath(join(repoRoot, "node_modules")), targetModules, "dir")
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
}

async function worktreePaths(repoRoot) {
  const { stdout } = await git(repoRoot, ["worktree", "list", "--porcelain"])
  const paths = stdout.split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => resolve(line.slice("worktree ".length)))
  return Promise.all(paths.map(async (path) => {
    try { return await realpath(path) } catch { return path }
  }))
}

export async function createChoreWorktree({ repoRoot, slug, worktreeRoot, baseline = false } = {}) {
  validateSlug(slug)
  const root = await realpath(resolve(repoRoot))
  const chorePath = join(root, "chores", "wip", slug, "chore.yaml")
  const choreText = await readChoreRecordText(chorePath)
  const chore = parseChoreRecord(choreText, slug)
  if (chore.worktree) {
    if (chore.status !== "in_progress") {
      throw new Error(`chore ${slug} has a worktree and must be claimed before it can be reused`)
    }
    if (!isAbsolute(chore.worktree)) throw new Error(`chore ${slug} worktree path must be absolute`)
    const recordedPath = resolve(chore.worktree)
    if (inside(root, recordedPath)) throw new Error("worktree directory must be outside the main repository")
    const existingPath = await realpath(recordedPath).catch((error) => {
      if (error.code === "ENOENT") throw new Error(`recorded worktree is missing: ${chore.worktree}`)
      throw error
    })
    if (!(await worktreePaths(root)).includes(existingPath)) {
      throw new Error(`recorded worktree is not registered: ${existingPath}`)
    }
    const topLevel = await realpath((await git(existingPath, ["rev-parse", "--show-toplevel"])).stdout.trim())
    if (topLevel !== existingPath) throw new Error("recorded worktree root does not match its repository")
    return {
      slug,
      worktree: existingPath,
      mode: chore.worktree_mode || "baseline",
      branch: chore.branch || null,
      baseline: chore.worktree_baseline,
      reused: true,
    }
  }

  const parent = resolve(worktreeRoot || join(dirname(root), `${basename(root)}-worktrees`))
  await mkdir(parent, { recursive: true })
  const canonicalParent = await realpath(parent)
  const target = resolve(canonicalParent, slug)
  if (inside(root, target)) throw new Error("worktree directory must be outside the main repository")
  if (!inside(canonicalParent, target) || target === canonicalParent) throw new Error("invalid worktree path")
  try {
    await lstat(target)
    throw new Error(`worktree path already exists: ${target}`)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  const registered = await worktreePaths(root)
  if (registered.includes(target)) throw new Error(`worktree is already registered: ${target}`)

  // A branch worktree starts from the committed HEAD of main. Uncommitted files on main
  // belong to someone else and are not part of the chore, so they do not force baseline mode.
  const currentBranch = (await git(root, ["branch", "--show-current"])).stdout.trim()
  // Baseline mode is opt-in (a patch-merge chore) or the only option off main.
  const dirtyMain = baseline || currentBranch !== "main"
  const branch = dirtyMain ? null : `chore/${slug}`
  if (branch && (await git(root, ["branch", "--list", branch])).stdout.trim()) {
    throw new Error(`branch already exists: ${branch}`)
  }
  await git(root, dirtyMain
    ? ["worktree", "add", "--detach", target, "HEAD"]
    : ["worktree", "add", "-b", branch, target, "HEAD"])
  let keepWorktree = false
  try {
    if (dirtyMain) {
      const { stdout: patch } = await git(root, ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "HEAD", "--"])
      if (patch) {
        const patchDir = await mkdtemp(join(tmpdir(), "qa-chore-baseline-"))
        const patchPath = join(patchDir, "baseline.patch")
        try {
          await writeFile(patchPath, patch, "utf8")
          await git(target, ["apply", "--binary", patchPath])
        } finally {
          await rm(patchDir, { recursive: true, force: true })
        }
      }
      await copyUntrackedFiles(root, target)
    } else {
      const targetRecord = join(target, "chores", "wip", slug, "chore.yaml")
      await mkdir(dirname(targetRecord), { recursive: true })
      await writeChoreRecord(targetRecord, await readChoreRecordText(chorePath))
    }
    await symlinkNodeModules(root, target)

    let baselineTree = null
    if (dirtyMain) {
      await git(target, ["add", "-A"])
      baselineTree = (await git(target, ["write-tree"])).stdout.trim()
    }
    const latestChoreText = await readChoreRecordText(chorePath)
    const latestChore = parseChoreRecord(latestChoreText, slug)
    if (latestChore.worktree) throw new Error(`chore ${slug} received another worktree while setup was running`)
    const updated = setFields(latestChoreText, {
      worktree: target,
      worktree_mode: dirtyMain ? "baseline" : "branch",
      branch,
      worktree_baseline: baselineTree,
    })
    await writeChoreRecord(chorePath, updated)
    if (!dirtyMain) await writeChoreRecord(join(target, "chores", "wip", slug, "chore.yaml"), await readChoreRecordText(chorePath))
    keepWorktree = true
    return { slug, worktree: target, mode: dirtyMain ? "baseline" : "branch", branch, baseline: baselineTree }
  } finally {
    if (!keepWorktree) {
      await git(root, ["worktree", "remove", "--force", target]).catch(() => {})
      if (branch) await git(root, ["branch", "-D", branch]).catch(() => {})
    }
  }
}

async function currentTreeFromWorktree({ worktreePath, baselineTree }) {
  const indexDir = await mkdtemp(join(tmpdir(), "qa-chore-merge-index-"))
  const indexPath = join(indexDir, "index")
  const env = { ...getConfig().environment, GIT_INDEX_FILE: indexPath }
  try {
    await git(worktreePath, ["read-tree", baselineTree], { env })
    await git(worktreePath, ["add", "-A"], { env })
    const { stdout } = await git(worktreePath, ["write-tree"], { env })
    return { tree: stdout.trim(), cleanup: () => rm(indexDir, { recursive: true, force: true }) }
  } catch (error) {
    await rm(indexDir, { recursive: true, force: true })
    throw error
  }
}


// Fallback when the patch does not apply: merge each changed file with a 3-way
// merge (base = chore baseline, ours = current main file, theirs = worktree
// file). Writes nothing unless every file merges without conflicts.
async function threeWayMerge({ root, baselineTree, currentTree }) {
  const { stdout: list } = await git(root, ["diff", "--name-status", "--no-renames", baselineTree, currentTree])
  const { stdout: numstat } = await git(root, ["diff", "--numstat", "--no-renames", baselineTree, currentTree])
  if (numstat.split("\n").some((line) => line.startsWith("-\t-\t"))) throw new Error("binary files need a clean patch")
  const show = async (tree, file) => {
    try { return (await git(root, ["show", `${tree}:${file}`])).stdout } catch { return null }
  }
  const readOurs = async (file) => {
    try { return await readFile(join(root, file), "utf8") } catch { return null }
  }
  const dir = await mkdtemp(join(tmpdir(), "qa-chore-3way-"))
  const writes = []
  const conflicts = []
  try {
    for (const line of list.split("\n").filter(Boolean)) {
      const [code, file] = line.split("\t")
      const base = await show(baselineTree, file)
      const theirs = await show(currentTree, file)
      const ours = await readOurs(file)
      if (code === "D") {
        if (ours === null) continue
        if (ours === base) writes.push({ file, remove: true })
        else conflicts.push(file)
        continue
      }
      if (base === null) {
        if (ours === null || ours === theirs) writes.push({ file, text: theirs })
        else conflicts.push(file)
        continue
      }
      if (ours === null) { conflicts.push(file); continue }
      const [a, b, c] = ["ours", "base", "theirs"].map((name) => join(dir, name))
      await Promise.all([writeFile(a, ours), writeFile(b, base), writeFile(c, theirs)])
      try {
        // Markdown docs keep both sides on overlap (union); code conflicts stay conflicts.
        const mode = file.endsWith(".md") ? ["--union"] : []
        const { stdout } = await execFileAsync("git", ["merge-file", "-p", ...mode, a, b, c], { encoding: "utf8", maxBuffer: GIT_BUFFER_LIMIT })
        writes.push({ file, text: stdout })
      } catch { conflicts.push(file) }
    }
    if (conflicts.length) throw new Error(`3-way merge conflicts in: ${conflicts.join(", ")}`)
    for (const item of writes) {
      const target = join(root, item.file)
      if (item.remove) { await rm(target, { force: true }); continue }
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, item.text)
    }
    return writes.length
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function mergeChoreWorktree({ repoRoot, slug, remove = false, beforeApply } = {}) {
  validateSlug(slug)
  const root = await realpath(resolve(repoRoot))
  const chorePath = join(root, "chores", "wip", slug, "chore.yaml")
  const choreText = await readChoreRecordText(chorePath)
  const chore = parseChoreRecord(choreText, slug)
  if (chore.worktree_mode === "branch") throw new Error(`chore ${slug} uses a branch; merge it with scripts/merge-queue.mjs`)
  const recordedPath = fieldValue(choreText, "worktree")
  if (!recordedPath || !isAbsolute(recordedPath)) throw new Error(`chore ${slug} has no absolute worktree path`)
  let worktreePath = resolve(recordedPath)
  if (inside(root, worktreePath)) throw new Error("refusing to merge a worktree inside the main repository")
  try { worktreePath = await realpath(worktreePath) }
  catch { throw new Error(`recorded worktree does not exist: ${recordedPath}`) }
  const registered = await worktreePaths(root)
  if (!registered.includes(worktreePath)) throw new Error(`recorded worktree is not registered: ${worktreePath}`)

  // Newly created worktrees store the baseline tree. Older hand-created worktrees
  // use their staged index as the baseline, which is the established layout.
  const baselineTree = fieldValue(choreText, "worktree_baseline") || (await git(worktreePath, ["write-tree"])).stdout.trim()
  const current = await currentTreeFromWorktree({ worktreePath, baselineTree })
  try {
    const { tree: currentTree } = current
    const { stdout: summary } = await git(root, ["diff", "--stat", baselineTree, currentTree])
    const { stdout: patch } = await git(root, ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", baselineTree, currentTree])
    const { stdout: changedOutput } = await git(root, ["diff", "--name-only", "-z", "--no-renames", baselineTree, currentTree])
    const changedFiles = changedOutput.split("\0").filter(Boolean)
    const changed = patch.length > 0
    process.stdout.write(`Worktree ${slug}: ${changed ? "changes found" : "no changes"}\n`)
    process.stdout.write(summary || "No file changes.\n")

    if (changed) {
      if (beforeApply) await beforeApply(changedFiles)
      const patchDir = await mkdtemp(join(tmpdir(), "qa-chore-merge-patch-"))
      const patchPath = join(patchDir, "worktree.patch")
      try {
        await writeFile(patchPath, patch, "utf8")
        try {
          await git(root, ["apply", "--check", "--binary", patchPath])
          await git(root, ["apply", "--binary", patchPath])
        } catch (applyError) {
          try {
            const merged = await threeWayMerge({ root, baselineTree, currentTree })
            process.stdout.write(`Patch did not apply; merged ${merged} files with a 3-way merge.\n`)
          } catch (mergeError) {
            throw new Error(`${applyError.message}; ${mergeError.message}`)
          }
        }
      } catch (error) {
        throw new Error(`worktree patch does not apply cleanly; worktree kept at ${worktreePath}: ${error.message}`)
      } finally {
        await rm(patchDir, { recursive: true, force: true })
      }
    }

    if (remove) {
      const latestChoreText = await readChoreRecordText(chorePath)
      if (fieldValue(latestChoreText, "worktree") !== worktreePath) {
        throw new Error("chore worktree path changed during merge; worktree was kept")
      }
      await git(root, ["worktree", "remove", "--force", worktreePath])
      const updated = setFields(latestChoreText, {
        worktree: null,
        worktree_mode: null,
        branch: null,
        worktree_baseline: null,
      })
      await writeChoreRecord(chorePath, updated)
    }
    return { slug, worktree: worktreePath, changed, changedFiles, removed: remove }
  } finally {
    await current.cleanup()
  }
}

function baselineMergeProfile(events, agentName, choreProfile) {
  if (!agentName) return choreProfile || null
  const event = [...events].reverse().find((item) =>
    ["helper_started", "agent_profile_recorded"].includes(item.event_type) && item.agent_name === agentName)
  return event?.profile || choreProfile || null
}

async function commitBaselineResult({ root, slug, files, profile }) {
  const choreRecord = `chores/wip/${slug}/chore.yaml`
  const expected = [...new Set([...files, choreRecord])].sort()
  await git(root, ["add", "--", ...expected])
  const staged = (await git(root, ["diff", "--cached", "--name-only", "-z"]))
    .stdout.split("\0").filter(Boolean).sort()
  if (!staged.length) return null
  if (staged.some((path) => !expected.includes(path))) {
    throw new Error(`baseline merge staged unrelated files: ${staged.filter((path) => !expected.includes(path)).join(", ")}`)
  }
  const args = ["commit", "-m", `chore(${slug}): merge baseline worktree`]
  if (String(profile || "").startsWith("claude-")) {
    args.push("-m", "Co-Authored-By: Claude <noreply@anthropic.com>")
  }
  await git(root, args)
  const dirty = (await statusPaths(root)).filter((path) => !isChoreWipPath(path))
  if (dirty.length) throw new Error(`main is not clean after baseline merge: ${dirty.slice(0, 5).join(", ")}`)
  return (await git(root, ["rev-parse", "HEAD"])).stdout.trim()
}

/** Merge a baseline worktree, verify main, then commit only the merged files and chore record. */
export async function mergeBaselineChoreWorktree({ repoRoot, slug, agentName = null, remove = false, runCheck = runBaselineCheck } = {}) {
  validateSlug(slug)
  const root = await realpath(resolve(repoRoot))
  const chorePath = join(root, "chores", "wip", slug, "chore.yaml")
  const chore = parseChoreRecord(await readChoreRecordText(chorePath), slug)
  if (chore.worktree_mode === "branch") throw new Error(`chore ${slug} uses a branch; merge it with scripts/merge-queue.mjs`)
  if ((await git(root, ["branch", "--show-current"])).stdout.trim() !== "main") {
    throw new Error("baseline merge requires main")
  }
  if (agentName) {
    const events = await readProgressEvents(join(root, "chores", "events.jsonl"))
    if (chore.status !== "reviewed") throw new Error(`chore ${slug} is not reviewed`)
    if (choreSubmitter(events, slug) === agentName) throw new Error(`agent ${agentName} submitted ${slug} and cannot merge it`)
  }

  await assertBaselineMergeClean(root, slug)
  let before = new Map()
  let merged
  try {
    merged = await mergeChoreWorktree({
      repoRoot: root,
      slug,
      beforeApply: async (files) => { before = await snapshotRepoFiles(root, files) },
    })
  } catch (error) {
    if (/worktree patch does not apply cleanly|3-way merge conflicts/.test(error.message) && agentName) {
      await setChoreStatus({ repoRoot: root, slug, status: "blocked", waitingOn: "task-master", agent: agentName, reason: "baseline merge conflict; worktree kept" })
      return { slug, status: "blocked", waiting_on: "task-master", reason: "baseline merge conflict; worktree kept" }
    }
    throw error
  }

  const after = await snapshotRepoFiles(root, merged.changedFiles)
  for (const script of ["check", "test"]) {
    try { await runCheck(root, script) }
    catch {
      const restored = await restoreRepoFiles(root, before, after)
      if (!restored) throw new Error(`npm run ${script} failed and main changed during baseline verification; manual recovery is required`)
      const reason = `npm run ${script} failed after baseline merge; main changes were restored`
      if (agentName) {
        await setChoreStatus({ repoRoot: root, slug, status: "blocked", waitingOn: "task-master", agent: agentName, reason })
        return { slug, status: "blocked", waiting_on: "task-master", reason }
      }
      throw new Error(reason)
    }
  }

  try {
    await assertBaselineMergeCleanForFiles(root, slug, merged.changedFiles)
    if (agentName) await setChoreStatus({ repoRoot: root, slug, status: "done", agent: agentName })
    if (remove) await clearChoreWorktreeMetadata({ repoRoot: root, slug, expectedWorktree: merged.worktree })
    const events = await readProgressEvents(join(root, "chores", "events.jsonl"))
    const commit = await commitBaselineResult({
      root,
      slug,
      files: merged.changedFiles,
      profile: baselineMergeProfile(events, agentName, chore.profile),
    })
    let cleanupWarning = null
    if (remove) {
      try { await git(root, ["worktree", "remove", "--force", merged.worktree]) }
      catch { cleanupWarning = "merge committed; worktree removal needs attention" }
    }
    return {
      slug,
      status: agentName ? "done" : chore.status,
      changed: merged.changed,
      files: merged.changedFiles,
      commit,
      cleanup_warning: cleanupWarning,
    }
  } catch (error) {
    throw new Error(`baseline merge was applied but could not be committed: ${error.message}`)
  }
}

async function assertBaselineMergeCleanForFiles(repoRoot, slug, changedFiles) {
  const allowed = new Set(changedFiles)
  const unrelated = (await statusPaths(repoRoot)).filter((path) => !allowed.has(path) && !isChoreWipPath(path))
  if (unrelated.length) throw new Error(`main has unrelated uncommitted changes; refusing baseline commit: ${unrelated.slice(0, 5).join(", ")}`)
}
