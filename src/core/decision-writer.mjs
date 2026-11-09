import { mkdir, open, stat, unlink } from "node:fs/promises"
import { dirname } from "node:path"
import { readProgressEvents } from "../progress-board.mjs"
import { appendManagedEvent, validateEvent } from "./event-types.mjs"
import { applyDecision } from "./managed-work.mjs"

// One writer at a time across processes. The lock file is created with "wx".
const RETRY_MS = 25
const WAIT_MS = 2_000
const STALE_MS = 10_000

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function acquire(lockPath) {
  const deadline = Date.now() + WAIT_MS
  for (;;) {
    try { return await open(lockPath, "wx", 0o600) }
    catch (error) {
      if (error.code !== "EEXIST") throw error
      try {
        const info = await stat(lockPath)
        if (Date.now() - info.mtimeMs > STALE_MS) { await unlink(lockPath).catch(() => {}); continue }
      } catch {}
      if (Date.now() >= deadline) return null
      await sleep(RETRY_MS)
    }
  }
}

/** Acquire the shared event-log decision lock for any atomic event writer. */
export async function acquireEventLogDecisionLock(eventPath) {
  await mkdir(dirname(eventPath), { recursive: true, mode: 0o700 })
  const lockPath = `${eventPath}.decision.lock`
  const handle = await acquire(lockPath)
  if (!handle) return null
  return async () => {
    await handle.close().catch(() => {})
    await unlink(lockPath).catch(() => {})
  }
}

// Reads, checks and appends inside the lock. Returns the applyDecision result
// shape (plus reason "invalid" or "lock_timeout"). The decision is appended
// first, then the proposal state event for a proposal.
export async function recordDecisionLocked({ eventPath, decision, sourceAgent }) {
  const input = { ...decision, source_agent: sourceAgent || decision.source_agent || "user" }
  const verdict = validateEvent(input)
  if (!verdict.ok) return { ok: false, reason: "invalid", errors: verdict.errors }
  const release = await acquireEventLogDecisionLock(eventPath)
  if (!release) return { ok: false, reason: "lock_timeout" }
  try {
    const result = applyDecision(await readProgressEvents(eventPath), input)
    if (!result.ok || result.duplicate) return result
    const event = await appendManagedEvent(input, { eventPath })
    if (result.proposal_event) await appendManagedEvent(result.proposal_event, { eventPath })
    return { ok: true, duplicate: false, event }
  } finally {
    await release()
  }
}
