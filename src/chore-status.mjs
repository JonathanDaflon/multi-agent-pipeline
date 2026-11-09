import { roleOf } from "./core/roles.mjs"
import { randomUUID } from "node:crypto"
import { link, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { appendProgressEvent } from "./progress-events.mjs"
import { readProgressEvents } from "./progress-board.mjs"
import { canonicalChoreStatus, fieldValue, readChoreRecordText, setFields, writeChoreRecord } from "./core/chore-record.mjs"
import { CHORE_STATUSES, CHORE_TRANSITIONS } from "./core/chore-states.mjs"
import { normalizeWaitingOn } from "./core/waiting-on.mjs"
import { buildChoreViews, choreViewFor } from "./core/chore-view.mjs"

export { canonicalChoreStatus, CHORE_STATUSES, CHORE_TRANSITIONS }

// A review has at most this many "changes requested" rounds. The next failed
// review blocks the chore on the task master instead.
export const MAX_REVIEW_ROUNDS = 2

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const AGENT_NAME = /^[A-Za-z0-9][\w.-]{0,63}$/

// The agent that moved the chore to needs_review most recently. Reviews and
// merges must come from a different agent.
export function choreSubmitter(events, slug) {
  return choreViewFor(buildChoreViews(events), slug).submitter
}

// Every "changes requested" event for the chore, oldest first.
export function reviewRounds(events, slug) {
  return events.filter((event) => event.event_type === "chore_status_changed"
    && event.item_id === slug && event.status === "changes_requested")
}

// Rounds already used; 0 before the first changes_requested.
export function reviewRound(events, slug) {
  return choreViewFor(buildChoreViews(events), slug).round
}

// The reviewer who requested changes most recently.
export function choreReviewer(events, slug) {
  return choreViewFor(buildChoreViews(events), slug).reviewer
}

// The reason from the latest changes_requested event, without the prefix.
export function reviewReason(events, slug) {
  return choreViewFor(buildChoreViews(events), slug).reason
}

// The agent that holds the chore: its last claim, or its own block. A block set
// by the merge queue or a reviewer (from reviewed or needs_review) is not a claim.
const NOT_OWNERS = new Set(["task-master", "helper-wake", "merge-queue"])
export function choreResumeOwner(events, slug) {
  const statusEvent = [...events].reverse().find((event) => event.event_type === "chore_status_changed"
    && event.item_id === slug && event.agent && !NOT_OWNERS.has(roleOf(event.agent))
    && (event.status === "in_progress" || (event.status === "blocked" && ["in_progress", "changes_requested"].includes(event.from_status))))
  if (statusEvent) return statusEvent.agent
  const assignment = [...events].reverse().find((event) => event.event_type === "work_assigned"
    && (event.work_type || event.item_type) === "chore" && (event.work_id || event.item_id) === slug
    && event.assigned_agent)
  if (assignment) return assignment.assigned_agent
  const handoff = [...events].reverse().find((event) => event.event_type === "helper_started"
    && event.item_id === slug && event.agent_name)
  return handoff?.agent_name || null
}

function statusEventTitle(slug) {
  const safeSlug = String(slug).replace(/\d+/g, "id").slice(0, 150)
  return `Chore ${safeSlug}`
}

function statusEventFailure(error) {
  const message = String(error?.message || "event publish failed").replace(/[\r\n]+/g, " ").trim()
  if (/^[a-z_]+ (?:contains sensitive data|exceeds \d+ characters|must\b|is required|requires\b)/.test(message)) {
    return message.slice(0, 180)
  }
  return "event validation or publish failed"
}

const LOCK_ATTEMPTS = 40
const LOCK_RETRY_MS = 50
// A lock file with no pid yet belongs to a process between open and write.
// Reread this many times before treating it as abandoned.
const LOCK_EMPTY_GRACE = 3

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

// One status change per chore at a time.
//
// Primary: an SQLite write transaction on chores/wip/<slug>/.lock.sqlite.
// SQLite takes a real OS lock (fcntl), so a holder that dies releases it at
// once and there is no stale state to reclaim and no generation to verify.
// Within one process, calls for the same chore are serialized first, because
// one process cannot wait on its own transaction.
//
// Fallback: the token file lock below, for a Node without node:sqlite.

const LOCK_TIMEOUT_MS = 10_000
const LOCK_POLL_MS = 50
const inProcessLocks = new Map()
let sqlitePromise = null

function loadSqlite() {
  if (!sqlitePromise) {
    // node:sqlite prints an experimental warning on first import; the lock is
    // the only user, so silence that one line.
    const original = process.emitWarning
    process.emitWarning = (warning, ...rest) => {
      if (String(warning?.message || warning).includes("SQLite")) return undefined
      return original.call(process, warning, ...rest)
    }
    sqlitePromise = import("node:sqlite").catch(() => null).finally(() => { process.emitWarning = original })
  }
  return sqlitePromise
}

async function acquireSqliteLock(path, { timeoutMs, pollMs, now = Date.now }) {
  const sqlite = await loadSqlite()
  if (!sqlite?.DatabaseSync) return null
  const deadline = now() + timeoutMs
  for (;;) {
    const db = new sqlite.DatabaseSync(path)
    try {
      db.exec("PRAGMA busy_timeout = 0")
      db.exec("CREATE TABLE IF NOT EXISTS lock (id INTEGER PRIMARY KEY, holder TEXT)")
      db.exec("BEGIN IMMEDIATE")
      db.prepare("INSERT OR REPLACE INTO lock (id, holder) VALUES (1, ?)").run(String(process.pid))
      return { release() { try { db.exec("ROLLBACK") } catch {} try { db.close() } catch {} } }
    } catch (error) {
      try { db.close() } catch {}
      if (!/SQLITE_BUSY|database is locked/.test(String(error?.message || error?.code || ""))) throw error
      if (now() >= deadline) throw new Error(`chore lock ${path} is held by another process`)
      await new Promise((resolve) => setTimeout(resolve, pollMs))
    }
  }
}

export async function withChoreLock(repoRoot, slug, run, {
  strategy = "auto", timeoutMs = LOCK_TIMEOUT_MS, pollMs = LOCK_POLL_MS, ...fileOptions
} = {}) {
  // The token file lock handles same-process contention itself (it waits on
  // its own pid), so it needs no in-process gate.
  if (strategy === "file") return withFileLock(repoRoot, slug, run, fileOptions)
  const key = `${repoRoot}:${slug}`
  const previous = inProcessLocks.get(key) || Promise.resolve()
  let open
  const gate = new Promise((resolve) => { open = resolve })
  const chain = previous.then(() => gate)
  inProcessLocks.set(key, chain)
  await previous
  try {
    const lock = strategy === "file" ? null
      : await acquireSqliteLock(join(repoRoot, "chores", "wip", slug, ".lock.sqlite"), { timeoutMs, pollMs })
    if (lock) {
      try { return await run() } finally { lock.release() }
    }
    return await withFileLock(repoRoot, slug, run, fileOptions)
  } finally {
    open()
    if (inProcessLocks.get(key) === chain) inProcessLocks.delete(key)
  }
}

// File-based fallback for a Node without node:sqlite. The lock file holds a token
// "<pid>:<uuid>". A caller proceeds only after it reads its own token back,
// so two callers can never both believe they hold the lock. A live holder
// makes the caller wait briefly, then give up with a clear error. A lock with
// no token yet is reread a few times first: its owner may be between open and
// write. A lock whose pid is dead is reclaimed under a separate reclaim mutex
// after a fresh read, so only one claimant removes it and never a lock that
// another claimant created after the stale read.
async function withFileLock(repoRoot, slug, run, {
  attempts = LOCK_ATTEMPTS, retryMs = LOCK_RETRY_MS, emptyGrace = LOCK_EMPTY_GRACE, hooks = {},
} = {}) {
  const lockPath = join(repoRoot, "chores", "wip", slug, ".lock")
  const reclaimPath = `${lockPath}.reclaim`
  const token = `${process.pid}:${randomUUID()}`
  const wait = () => new Promise((resolve) => setTimeout(resolve, retryMs))
  const readLock = (path) => readFile(path, "utf8").catch((error) => (error.code === "ENOENT" ? null : ""))
  const pidOf = (contents) => Number.parseInt(String(contents || ""), 10)
  const alive = (pid) => Number.isInteger(pid) && pid > 0 && (pid === process.pid || processAlive(pid))

  let held = false
  let emptyReads = 0
  for (let attempt = 0; !held; attempt += 1) {
    if (attempt > attempts) throw new Error(`chore ${slug} is locked by another process`)
    let handle
    try {
      handle = await open(lockPath, "wx", 0o600)
    } catch (error) {
      if (error.code !== "EEXIST") throw error
      const contents = await readLock(lockPath)
      if (contents === null) continue // released between open and read; try again
      if (alive(pidOf(contents))) {
        if (attempt >= attempts) throw new Error(`chore ${slug} is locked by pid ${pidOf(contents)}`)
        await wait()
        continue
      }
      if (!contents.trim() && emptyReads < emptyGrace) {
        emptyReads += 1
        await wait()
        continue
      }
      await hooks.afterStaleRead?.()
      await reclaimStaleLock({ lockPath, reclaimPath, seen: contents, alive, pidOf, readLock, hooks })
      continue
    }
    await handle.writeFile(token, "utf8")
    await handle.close()
    // Verify: a reclaimer may have removed an empty lock during the grace.
    if ((await readLock(lockPath)) === token) held = true
    else await wait()
  }
  try {
    return await run()
  } finally {
    // Release only our own generation of the lock.
    if ((await readLock(lockPath)) === token) await rm(lockPath, { force: true })
  }
}

// Remove a stale lock under the reclaim mutex, after a fresh read confirms
// it is still the same stale content. If the mutex is held by a live
// process, do nothing: that process is reclaiming.
async function reclaimStaleLock({ lockPath, reclaimPath, seen, alive, pidOf, readLock, hooks = {} }) {
  let mutex
  try {
    mutex = await open(reclaimPath, "wx", 0o600)
  } catch (error) {
    if (error.code !== "EEXIST") throw error
    // Another reclaimer's mutex exists. Remove it only if it is the same dead
    // generation we read: remember its inode, move it aside, and check the
    // inode of what we moved. If a newer reclaimer replaced it in between, we
    // moved a live mutex; put it back and leave it alone.
    let seenStat
    try { seenStat = await stat(reclaimPath) } catch { return }
    const contents = await readLock(reclaimPath)
    if (contents === null || alive(pidOf(contents))) return
    await hooks.afterReclaimRead?.()
    const aside = `${reclaimPath}.dead-${process.pid}-${randomUUID()}`
    try { await rename(reclaimPath, aside) } catch { return }
    let movedStat
    try { movedStat = await stat(aside) } catch { return }
    if (movedStat.ino !== seenStat.ino || movedStat.dev !== seenStat.dev) {
      // A newer generation: restore it unless an even newer one already exists.
      try { await link(aside, reclaimPath) } catch {}
    }
    await rm(aside, { force: true })
    return
  }
  try {
    await mutex.writeFile(String(process.pid), "utf8")
    await mutex.close()
    let lockGeneration
    try { lockGeneration = await stat(lockPath) } catch { return }
    const fresh = await readLock(lockPath)
    if (fresh === null || fresh !== seen || alive(pidOf(fresh))) return

    await hooks.afterLockReclaimRead?.()

    // Move the exact generation we inspected aside. Re-read that inode after
    // the rename: an owner may have written its token after our stale read.
    const aside = `${lockPath}.stale-${process.pid}-${randomUUID()}`
    try { await rename(lockPath, aside) } catch { return }
    let movedGeneration
    try { movedGeneration = await stat(aside) } catch { return }
    if (movedGeneration.ino !== lockGeneration.ino || movedGeneration.dev !== lockGeneration.dev) {
      // The path changed after our read. Restore what we moved only if the
      // pathname is still free; never replace a newer lock generation.
      try { await link(aside, lockPath) } catch (error) { if (error.code !== "EEXIST") throw error }
      await rm(aside, { force: true })
      return
    }
    const movedContents = await readLock(aside)
    if (movedContents !== fresh || alive(pidOf(movedContents))) {
      try { await link(aside, lockPath) } catch (error) { if (error.code !== "EEXIST") throw error }
      await rm(aside, { force: true })
      return
    }
    await rm(aside, { force: true })
  } finally {
    await rm(reclaimPath, { force: true })
  }
}

// Change a chore status under the per-chore lock. `expect` makes the change
// conditional: it fails when the record is not in that status, so two
// concurrent claims of the same queued chore cannot both succeed.
export async function setChoreStatus({ repoRoot, slug, status, waitingOn = null, agent = null, reason = null, expect = null, now = new Date() }) {
  if (!SLUG.test(String(slug || "")) || slug.length > 64) throw new Error("invalid chore slug")
  const wanted = canonicalChoreStatus(status)
  const conditional = expect == null ? null : canonicalChoreStatus(expect)
  if (conditional != null && !CHORE_STATUSES.includes(conditional)) throw new Error("invalid expected status")
  return withChoreLock(repoRoot, slug, () => setChoreStatusLocked({ repoRoot, slug, status: wanted, waitingOn, agent, reason, expect: conditional, now }))
}

async function setChoreStatusLocked({ repoRoot, slug, status, waitingOn, agent, reason, expect, now }) {
  if (!CHORE_STATUSES.includes(status)) throw new Error("invalid chore status")
  // The retired "orchestrator" name is stored as "task-master"; other values are refused for a blocker.
  waitingOn = normalizeWaitingOn(waitingOn)
  if (status === "blocked" && !waitingOn) throw new Error("blocked status requires waiting_on: task-master, user, or host")
  if (agent != null && !AGENT_NAME.test(String(agent))) throw new Error("invalid agent name")
  if (["needs_review", "reviewed", "changes_requested"].includes(status) && !agent) throw new Error(`${status} requires --agent`)
  if (status === "changes_requested" && !String(reason || "").trim()) throw new Error("changes_requested requires --reason")

  const chorePath = join(repoRoot, "chores", "wip", slug, "chore.yaml")
  const original = await readChoreRecordText(chorePath)
  const currentStatus = canonicalChoreStatus(fieldValue(original, "status"))
  if (expect != null && currentStatus !== expect) throw new Error(`chore ${slug} is ${currentStatus || "missing"}, expected ${expect}`)
  if (!CHORE_STATUSES.includes(currentStatus)) throw new Error(`invalid current chore status: ${currentStatus || "missing"}`)
  if (!CHORE_TRANSITIONS[currentStatus].includes(status)) throw new Error(`transition not allowed: ${currentStatus} -> ${status}`)
  const eventPath = join(repoRoot, "chores", "events.jsonl")
  if (currentStatus === "blocked" && status === "in_progress") {
    if (!agent) throw new Error("resuming a blocked chore requires --agent")
    const owner = choreResumeOwner(await readProgressEvents(eventPath), slug)
    if (!owner || owner !== agent) throw new Error(`only the chore owner (${owner || "unknown"}) can resume ${slug}`)
  }
  // The task master is not a chore owner: it may not claim or hold work.
  if (status === "in_progress" && NOT_OWNERS.has(agent)) throw new Error(`${agent} cannot own chore ${slug}; a chore seat must claim it`)
  if (currentStatus === "needs_review" && status === "in_progress" && !String(reason || "").trim()) {
    throw new Error("returning a chore from needs_review requires --reason")
  }
  let round = null
  let refused = null
  if (agent && ["needs_review", "reviewed"].includes(currentStatus) && ["reviewed", "changes_requested", "in_progress", "done"].includes(status)) {
    if (choreSubmitter(await readProgressEvents(eventPath), slug) === agent) {
      throw new Error(`agent ${agent} submitted ${slug} and cannot review or merge it`)
    }
  }
  if (currentStatus === "changes_requested" && status === "needs_review") {
    const submitter = choreSubmitter(await readProgressEvents(eventPath), slug)
    if (submitter && agent !== submitter) throw new Error(`only the author (${submitter}) can resubmit ${slug}`)
  }
  if (status === "changes_requested") {
    round = reviewRound(await readProgressEvents(eventPath), slug) + 1
    if (round > MAX_REVIEW_ROUNDS) {
      // Third failed review: no more rounds. Block on the task master instead.
      refused = "changes_requested"
      status = "blocked"
      waitingOn = "task-master"
    }
  }

  let updated = setFields(original, { status })
  if (currentStatus === "blocked" || status === "blocked") updated = setFields(updated, { waiting_on: status === "blocked" ? waitingOn : null })
  await writeChoreRecord(chorePath, updated)

  try {
    const title = statusEventTitle(slug)
    await appendProgressEvent({
      event_type: "chore_status_changed",
      item_type: "chore",
      item_id: slug,
      source_agent: agent || "task-master",
      source: "chore-record",
      title,
      from_status: currentStatus,
      status,
      waiting_on: status === "blocked" ? waitingOn : null,
      agent,
      progress: `${currentStatus} → ${status}`,
      summary: refused
        ? `${currentStatus} → ${status}: review round ${round} refused, max ${MAX_REVIEW_ROUNDS} rounds: ${String(reason).trim()}`
        : status === "changes_requested"
          ? `${currentStatus} → ${status} (round ${round}): ${String(reason).trim()}`
          : reason ? `${currentStatus} → ${status}: ${String(reason).trim()}` : null,
      updated_at: now.toISOString(),
    }, { eventPath, now })
  } catch (error) {
    await writeChoreRecord(chorePath, original)
    const detail = statusEventFailure(error)
    try {
      await appendProgressEvent({
        event_type: "status_change_failed",
        item_type: "chore",
        item_id: slug,
        source_agent: agent || "task-master",
        source: "chore-record",
        title: statusEventTitle(slug),
        from_status: currentStatus,
        status: "failed",
        summary: `Status change event failed: ${detail}`,
        updated_at: now.toISOString(),
      }, { eventPath, now })
    } catch {}
    throw new Error(`status write rolled back because event publish failed: ${detail}`)
  }
  return {
    slug,
    from_status: currentStatus,
    status,
    waiting_on: status === "blocked" ? waitingOn : null,
    agent,
    ...(round ? { round } : {}),
    ...(refused ? { refused } : {}),
  }
}
