#!/usr/bin/env node
// READ-ONLY triage of chore worktrees. It never deletes, moves, merges or
// edits anything in the main checkout or in any worktree. It only runs git
// read commands, hashes files, and writes scratch files under the OS temp dir.
//
//   node scripts/triage-worktrees.mjs [--repo <main checkout>] [--worktrees <dir>] [--json]
//
// A chore's own change is "worktree files vs the chore's recorded
// worktree_baseline tree" (the same baseline mergeChoreWorktree uses). Each own
// file is then compared with the current working file in the main checkout.

import { execFile, spawn } from "node:child_process"
import { promisify } from "node:util"
import { lstat, mkdtemp, readdir, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const execFileAsync = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const ACTIVE = new Set(["in_progress", "assigned", "needs_review", "changes_requested", "reviewed", "blocked", "review"])
// Paths owned by main (records, events, locks) or not source. Never part of a chore's own change.
const IGNORED = (path) => path.startsWith("chores/") || path === "node_modules" || path.startsWith("node_modules/")

async function git(cwd, args, options = {}) {
  try {
    return (await execFileAsync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...options })).stdout
  } catch (error) {
    throw new Error(`git ${args[0]} failed: ${error.stderr?.trim() || error.message}`)
  }
}

function hashPaths(paths) {
  if (!paths.length) return Promise.resolve([])
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", ["hash-object", "--no-filters", "--stdin-paths"], { stdio: ["pipe", "pipe", "pipe"] })
    let out = ""
    let err = ""
    child.stdout.on("data", (chunk) => { out += chunk })
    child.stderr.on("data", (chunk) => { err += chunk })
    child.on("error", reject)
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`git hash-object failed: ${err.trim()}`))
      resolvePromise(out.split("\n").filter(Boolean))
    })
    child.stdin.end(paths.join("\n") + "\n")
  })
}

function hashString(text) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", ["hash-object", "--stdin"], { stdio: ["pipe", "pipe", "pipe"] })
    let out = ""
    child.stdout.on("data", (chunk) => { out += chunk })
    child.on("error", reject)
    child.on("close", (code) => code === 0 ? resolvePromise(out.trim()) : reject(new Error("git hash-object failed")))
    child.stdin.end(text)
  })
}

// Map relative path -> blob id for the files that exist under root. null when absent or a directory.
async function hashFiles(root, relPaths) {
  const result = new Map()
  const regular = []
  for (const rel of relPaths) {
    let stat = null
    try { stat = await lstat(join(root, rel)) } catch {}
    if (!stat || stat.isDirectory()) result.set(rel, null)
    else if (stat.isSymbolicLink()) result.set(rel, await hashString(await readlink(join(root, rel))))
    else regular.push(rel)
  }
  const hashes = await hashPaths(regular.map((rel) => join(root, rel)))
  regular.forEach((rel, index) => result.set(rel, hashes[index]))
  return result
}

async function treeMap(repo, tree) {
  const map = new Map()
  const out = await git(repo, ["ls-tree", "-r", "-z", tree])
  for (const entry of out.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t")
    const [mode, type, id] = entry.slice(0, tab).split(" ")
    if (type === "blob" && mode !== "160000") map.set(entry.slice(tab + 1), id)
  }
  return map
}

async function indexMap(worktree) {
  const map = new Map()
  const out = await git(worktree, ["ls-files", "-s", "-z"])
  for (const entry of out.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t")
    const [mode, id, stage] = entry.slice(0, tab).split(" ")
    if (stage === "0" && mode !== "160000") map.set(entry.slice(tab + 1), id)
  }
  return map
}

async function isGitWorktree(path) {
  try { await lstat(join(path, ".git")); return true } catch { return false }
}

// Every directory that is a git worktree: top-level ones and one level of nesting.
async function discoverWorktrees(worktreesDir) {
  const found = []
  const entries = (await readdir(worktreesDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort()
  for (const name of entries) {
    const path = join(worktreesDir, name)
    if (await isGitWorktree(path)) { found.push({ path, name, parent: null }); continue }
    let nested = []
    try { nested = (await readdir(path, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort() } catch {}
    let any = false
    for (const child of nested) {
      if (await isGitWorktree(join(path, child))) { found.push({ path: join(path, child), name: child, parent: name }); any = true }
    }
    if (!any) found.push({ path, name, parent: null, notGit: true })
  }
  return found
}

async function readRecords(repo, parseChoreRecord, readChoreRecordText) {
  const wip = join(repo, "chores", "wip")
  const records = new Map()
  for (const entry of await readdir(wip, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue
    try { records.set(entry.name, parseChoreRecord(await readChoreRecordText(join(wip, entry.name, "chore.yaml")), entry.name)) } catch {}
  }
  return records
}

// True when a 3-way merge (ours=main, base=baseline, theirs=worktree) changes nothing: main already holds the change.
async function changeContained({ baseText, mainPath, worktreePath }) {
  if (baseText == null) return false
  const dir = await mkdtemp(join(tmpdir(), "triage-contained-"))
  try {
    const [ours, theirs] = await Promise.all([readFile(mainPath), readFile(worktreePath)])
    if (ours.includes(0) || theirs.includes(0) || baseText.includes(0)) return false
    const [a, b, c] = ["ours", "base", "theirs"].map((n) => join(dir, n))
    await Promise.all([writeFile(a, ours), writeFile(b, baseText), writeFile(c, theirs)])
    try {
      const { stdout } = await execFileAsync("git", ["merge-file", "-p", a, b, c], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      return stdout === ours.toString("utf8")
    } catch { return false }
  } catch { return false } finally { await rm(dir, { recursive: true, force: true }) }
}

// Evidence for diverged files: how many of the chore's added lines (non-trivial ones) still exist in main's file.
async function addedLinesInMain({ baseText, mainPath, worktreePath }) {
  if (baseText == null) return null
  const dir = await mkdtemp(join(tmpdir(), "triage-lines-"))
  try {
    const mainText = await readFile(mainPath, "utf8")
    const base = join(dir, "base")
    await writeFile(base, baseText)
    let diff = ""
    try { await execFileAsync("git", ["diff", "--no-index", "--unified=0", base, worktreePath], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }) }
    catch (error) { diff = error.stdout || "" }
    const mainLines = new Set(mainText.split("\n").map((l) => l.trim()))
    const added = diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1).trim()).filter((l) => l.length >= 4)
    return `${added.filter((l) => mainLines.has(l)).length}/${added.length}`
  } catch { return null } finally { await rm(dir, { recursive: true, force: true }) }
}

async function ownChanges({ repo, worktree, record }) {
  let baseline
  let baselineSource
  if (record.worktree_mode === "branch") {
    const base = (await git(worktree, ["merge-base", "HEAD", "main"])).trim()
    baseline = await treeMap(repo, `${base}^{tree}`)
    baselineSource = `merge-base ${base.slice(0, 7)}`
  } else if (record.worktree_baseline) {
    baseline = await treeMap(repo, record.worktree_baseline)
    baselineSource = `tree ${record.worktree_baseline.slice(0, 7)}`
  } else {
    // Older hand-created worktrees use their staged index as the baseline (same rule as mergeChoreWorktree).
    baseline = await indexMap(worktree)
    baselineSource = "staged index (no worktree_baseline recorded)"
  }

  const listing = await git(worktree, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
  const tracked = new Set((await git(worktree, ["ls-files", "-z", "--cached"])).split("\0").filter(Boolean))
  const present = [...new Set(listing.split("\0").filter(Boolean))].filter((p) => !IGNORED(p))
  const wtHash = await hashFiles(worktree, present)
  const own = []
  for (const path of present) {
    const w = wtHash.get(path)
    if (w == null) continue
    if (baseline.get(path) !== w) own.push({ path, base: baseline.get(path) ?? null, work: w })
  }
  const seen = new Set(present)
  const deletedCandidates = [...baseline.keys()].filter((p) => !IGNORED(p) && !seen.has(p))
  const gone = await hashFiles(worktree, deletedCandidates)
  for (const path of deletedCandidates) {
    if (gone.get(path) == null) own.push({ path, base: baseline.get(path), work: null })
  }

  const mainHash = await hashFiles(repo, own.map((f) => f.path))
  const files = []
  for (const f of own.sort((x, y) => x.path.localeCompare(y.path))) {
    const m = mainHash.get(f.path) ?? null
    let state
    if (f.work == null) state = m == null ? "identical" : m === f.base ? "unmerged" : "diverged"
    else if (m === f.work) state = "identical"
    else if (m == null) state = "missing"
    else if (m === f.base) state = "unmerged"
    else {
      const baseText = f.base ? await git(repo, ["cat-file", "blob", f.base], { encoding: "buffer" }).catch(() => null) : null
      const paths = { baseText, mainPath: join(repo, f.path), worktreePath: join(worktree, f.path) }
      state = await changeContained(paths) ? "contained" : "diverged"
      if (state === "diverged" && f.work != null) {
        const lines = await addedLinesInMain(paths)
        files.push({ path: f.path, state, deleted: false, tracked: tracked.has(f.path), added_lines_in_main: lines })
        continue
      }
    }
    files.push({ path: f.path, state, deleted: f.work == null, tracked: tracked.has(f.path) })
  }
  return { files, baselineSource }
}

const NOT_IN_MAIN = new Set(["unmerged", "missing", "diverged"])

function classify({ record, owned, superseded }) {
  if (!record) return { cls: "orphan", reason: "no chore record for this directory" }
  if (superseded) return { cls: "orphan", reason: superseded }
  const status = record.status
  if (owned.error) {
    return { cls: "unknown", reason: `cannot compute own changes: ${owned.error}` }
  }
  const files = owned.files
  const notInMain = files.filter((f) => NOT_IN_MAIN.has(f.state))
  if (ACTIVE.has(status)) {
    const note = status === "reviewed"
      ? (notInMain.length ? "reviewed, merge pending" : "reviewed, own changes already in main (status not advanced)")
      : null
    return { cls: "active", reason: note, waiting_on: status === "blocked" ? record.waiting_on || null : undefined }
  }
  if (status === "queued") {
    return files.length === 0
      ? { cls: "queued_unstarted", reason: null }
      : { cls: "unknown", reason: `queued but worktree has ${files.length} own changed file(s)` }
  }
  if (status === "done" || status === "cancelled") {
    if (notInMain.length === 0) {
      return { cls: "merged_stale", reason: files.length ? null : "no own changes" }
    }
    if (status === "done") return { cls: "done_unmerged", reason: "own-changed files not in main" }
    return { cls: "unknown", reason: "cancelled with changes not in main (likely abandoned on purpose; human decision)" }
  }
  return { cls: "unknown", reason: `unrecognised chore status: ${status}` }
}

export async function triageWorktrees({ repo, worktrees } = {}) {
  const root = await realpath(resolve(repo))
  const dir = await realpath(resolve(worktrees || `${root}-worktrees`))
  const libRoot = await lstat(join(root, "src/core/chore-record.mjs")).then(() => root, () => resolve(HERE, ".."))
  const { parseChoreRecord, readChoreRecordText } = await import(pathToFileURL(join(libRoot, "src/core/chore-record.mjs")).href)
  const records = await readRecords(root, parseChoreRecord, readChoreRecordText)
  const commonDir = await realpath(join(root, ".git")).catch(() => null)

  const byWorktree = new Map()
  for (const record of records.values()) {
    if (!record.worktree) continue
    byWorktree.set(await realpath(record.worktree).catch(() => resolve(record.worktree)), record)
  }

  const results = []
  for (const entry of await discoverWorktrees(dir)) {
    const path = await realpath(entry.path)
    const item = {
      slug: null, status: null, owner: null, class: null, reason: null,
      worktree: path, relative: entry.parent ? `${entry.parent}/${entry.name}` : entry.name,
      baseline: null, own_files: [], own_count: 0, not_in_main_count: 0, own_tracked_count: 0,
    }
    try {
      let record = byWorktree.get(path) || null
      let superseded = null
      if (!record) {
        const candidate = records.get(entry.name)
        if (entry.notGit) {
          item.class = "unknown"; item.reason = "directory is not a git worktree and has no nested worktree"
          item.slug = candidate?.slug || null
          results.push(item); continue
        }
        if (candidate && candidate.worktree) {
          record = candidate
          superseded = `chore ${candidate.slug} now uses ${candidate.worktree}; this is an older copy`
        } else if (candidate) {
          item.slug = candidate.slug; item.status = candidate.status; item.owner = candidate.agent || candidate.owner
          item.class = "unknown"
          item.reason = "chore record has no worktree/baseline recorded (cleared), cannot compute own changes; not safe to call merged_stale"
          results.push(item); continue
        } else {
          item.slug = entry.name
          item.class = "orphan"; item.reason = "no chore record for this directory"
          results.push(item); continue
        }
      }
      item.slug = record.slug; item.status = record.status; item.owner = record.agent || record.owner || null
      item.baseline = record.worktree_baseline || null
      if (superseded) {
        item.class = "orphan"; item.reason = superseded
        item.status = record.status
        results.push(item); continue
      }
      const common = await git(path, ["rev-parse", "--git-common-dir"]).then((s) => realpath(resolve(path, s.trim())), () => null)
      if (!common || common !== commonDir) {
        item.class = "unknown"; item.reason = "worktree does not belong to the main repository"
        results.push(item); continue
      }
      const owned = await ownChanges({ repo: root, worktree: path, record })
      if (owned.files) {
        item.own_files = owned.files
        item.own_count = owned.files.length
        item.not_in_main_count = owned.files.filter((f) => NOT_IN_MAIN.has(f.state)).length
        item.own_tracked_count = owned.files.filter((f) => f.tracked).length
      }
      const verdict = classify({ record, owned })
      item.class = verdict.cls
      item.reason = verdict.reason
      if (verdict.waiting_on !== undefined) item.waiting_on = verdict.waiting_on
    } catch (error) {
      item.class = "unknown"; item.reason = `error: ${error.message}`
    }
    results.push(item)
  }

  const totals = {}
  for (const item of results) totals[item.class] = (totals[item.class] || 0) + 1
  return { repo: root, worktrees: dir, generated_at: new Date().toISOString(), totals, entries: results }
}

function pad(text, width) { return String(text ?? "").padEnd(width) }

export function renderTable(report) {
  const rows = report.entries.map((e) => [e.relative, e.status || "-", e.class, String(e.own_count), String(e.not_in_main_count)])
  const head = ["worktree", "status", "class", "own", "not_in_main"]
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)))
  const line = (r) => r.map((c, i) => pad(c, widths[i])).join("  ").trimEnd()
  const out = [line(head), line(widths.map((w) => "-".repeat(w))), ...rows.map(line), "", "Totals:"]
  for (const [cls, count] of Object.entries(report.totals).sort()) out.push(`  ${cls}: ${count}`)
  const details = report.entries.filter((e) => ["done_unmerged", "unknown"].includes(e.class) || e.waiting_on)
  if (details.length) out.push("", "Details:")
  for (const e of details) {
    out.push(`  ${e.relative} [${e.class}] ${e.reason || ""}${e.waiting_on ? ` waiting_on=${e.waiting_on}` : ""}`.trimEnd())
    for (const f of e.own_files.filter((x) => NOT_IN_MAIN.has(x.state))) out.push(`    ${f.state}: ${f.path}${f.added_lines_in_main ? ` (added lines found in main: ${f.added_lines_in_main})` : ""}`)
  }
  return out.join("\n")
}

function parseArgs(argv) {
  const args = { repo: null, worktrees: null, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--repo") args.repo = argv[++i]
    else if (argv[i] === "--worktrees") args.worktrees = argv[++i]
    else if (argv[i] === "--json") args.json = true
    else throw new Error(`unknown argument: ${argv[i]}`)
  }
  return args
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2))
    const report = await triageWorktrees({
      repo: args.repo || dirname(await realpath(resolve((await git(process.cwd(), ["rev-parse", "--git-common-dir"])).trim()))),
      worktrees: args.worktrees,
    })
    process.stdout.write(args.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderTable(report)}\n`)
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exit(1)
  }
}
