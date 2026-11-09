import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { watch } from "node:fs"
import { agentState } from "../agent-state.mjs"
import { getConfig } from "./config.mjs"
import { EVENT_SHAPES } from "./event-types.mjs"

// The one parser for chores/events.jsonl. Every reader goes through readEvents or tail.

export const PROGRESS_EVENT_TYPES = new Set([
  "ask", "progress", "chore_status_changed", "agent_status_changed", "agent_profile_recorded", "queue_reordered",
  "helper_started", "work_assigned", "delivery_sent", "work_completed", "pr_opened", "ack", "user_acknowledged", "stop_requested", "notification", "status_change_failed",
])
const KNOWN_EVENT_TYPES = new Set([...PROGRESS_EVENT_TYPES, ...Object.keys(EVENT_SHAPES)])
const MAX_EVENT_CHARACTERS = 65_536
const TAIL_MIN_INTERVAL_MS = 10_000

// Unknown types are kept in the output. Each one is reported once per reporter.
export function createUnknownTypeReporter(write = (message) => process.stderr.write(message)) {
  const reported = new Set()
  return (type) => {
    if (reported.has(type)) return
    reported.add(type)
    write(`event-log: unknown event_type ${type}; kept, not dropped\n`)
  }
}
const reportUnknownType = createUnknownTypeReporter()

// v1 normalizer: fills the fields readers rely on, so older records read the same as new ones.
export function normalizeV1(event) {
  const normalized = {
    ...event,
    work_id: event.work_id || event.item_id || "unknown",
    work_type: event.work_type || event.item_type || "unknown",
    source_agent: event.source_agent || event.agent_name || event.agent || event.source || "legacy",
    summary: event.summary || event.progress || event.title || event.event_type || "event",
    changed_files: event.changed_files || [],
    checks: event.checks || [],
    timestamp: event.timestamp || event.updated_at || null,
  }
  if (event.item_type === "agent") {
    delete normalized.status
    delete normalized.from_status
    delete normalized.previous_status
    if (event.event_type === "agent_status_changed") {
      const herdrStatus = event.herdr_status || event.status || "unknown"
      normalized.agent_state = event.agent_state || agentState(herdrStatus)
      normalized.herdr_status = herdrStatus
      normalized.previous_agent_state = event.previous_agent_state || (event.previous_herdr_status || event.previous_status || event.from_status
        ? agentState(event.previous_herdr_status || event.previous_status || event.from_status)
        : null)
      normalized.previous_herdr_status = event.previous_herdr_status || event.previous_status || event.from_status || null
    }
  } else {
    normalized.status = event.status ?? null
  }
  return normalized
}

export function parseEventLine(line, lineNumber = 0) {
  let event
  try { event = JSON.parse(line) }
  catch { throw new Error(`Invalid event record at line ${lineNumber}`) }
  return normalizeV1(event)
}

// `after` is an event_id: events after it are returned. An unknown cursor returns the whole log.
// `item` matches work_id or item_id; `actor` matches source_agent; `types` is a list of event_type.
export async function readEvents(eventPath, {
  after = null,
  item = null,
  actor = null,
  types = null,
  reportUnknown = reportUnknownType,
} = {}) {
  let contents
  try { contents = await readFile(eventPath, "utf8") }
  catch (error) {
    if (error.code === "ENOENT") return []
    throw error
  }
  const lines = contents.split(/\r?\n/)
  // A writer may be mid-append: a last line without a newline is not an error and waits for the next read.
  const unterminated = contents.length > 0 && !/\r?\n$/.test(contents)
  const events = []
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue
    if (unterminated && index === lines.length - 1) break
    const event = parseEventLine(line, index + 1)
    if (!KNOWN_EVENT_TYPES.has(event.event_type)) reportUnknown(event.event_type)
    events.push(event)
  }
  const cursor = after ? events.findIndex((event) => event.event_id === after) : -1
  const typeSet = types ? new Set(types) : null
  return events.slice(cursor + 1).filter((event) =>
    (!item || event.work_id === item || event.item_id === item)
    && (!actor || event.source_agent === actor)
    && (!typeSet || typeSet.has(event.event_type)))
}

// One line per event, fsynced. Callers validate first; this only writes.
export async function appendEvent(event, { eventPath }) {
  const serialized = `${JSON.stringify(event)}\n`
  if (serialized.length > MAX_EVENT_CHARACTERS) throw new Error("event record exceeds 65536 characters")
  await mkdir(dirname(eventPath), { recursive: true, mode: 0o700 })
  const handle = await open(eventPath, "a", 0o600)
  try {
    await handle.writeFile(serialized, "utf8")
    await handle.sync()
  } finally {
    await handle.close()
  }
  return event
}

// Cursors live in the dashboard state dir, one small file per reader name.
function cursorPath(name, stateDir) {
  const safe = String(name).replace(/[^a-zA-Z0-9_-]/g, "_")
  return join(stateDir || getConfig().settings.stateDir, "event-cursors", `${safe}.json`)
}

export async function readCursor(name, { stateDir } = {}) {
  try {
    const parsed = JSON.parse(await readFile(cursorPath(name, stateDir), "utf8"))
    return typeof parsed.event_id === "string" ? parsed.event_id : null
  } catch {
    return null
  }
}

export async function writeCursor(name, eventId, { stateDir } = {}) {
  const path = cursorPath(name, stateDir)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify({ event_id: eventId })}\n`, { encoding: "utf8", mode: 0o600 })
  await rename(temporary, path)
}

// Calls onEvent for each event appended after `after` (default: the current end of the log).
// The file's directory is watched so a log created later is still seen. Reads are spaced at
// least minIntervalMs apart (never less than 10 seconds); a burst of writes becomes one read.
export function tailSpacingMs(minIntervalMs = TAIL_MIN_INTERVAL_MS) {
  return Math.max(TAIL_MIN_INTERVAL_MS, Number(minIntervalMs) || 0)
}

export async function tail({ eventPath, after, onEvent, minIntervalMs = TAIL_MIN_INTERVAL_MS } = {}) {
  const spacing = tailSpacingMs(minIntervalMs)
  let cursor = after === undefined ? ((await readEvents(eventPath)).at(-1)?.event_id ?? null) : after
  let lastRunAt = 0
  let timer = null
  const run = async () => {
    timer = null
    lastRunAt = Date.now()
    try {
      const events = await readEvents(eventPath, { after: cursor })
      for (const event of events) {
        onEvent(event)
        cursor = event.event_id
      }
    } catch (error) {
      process.stderr.write(`event-log tail: ${String(error.message || error).replace(/[\r\n]+/g, " ")}\n`)
    }
  }
  const schedule = () => {
    if (timer) return
    timer = setTimeout(run, Math.max(0, spacing - (Date.now() - lastRunAt)))
  }
  const watcher = watch(dirname(eventPath), (_type, filename) => {
    if (filename === basename(eventPath)) schedule()
  })
  // Covers writes that landed between the cursor read and the watcher starting.
  schedule()
  return {
    cursor: () => cursor,
    stop() {
      watcher.close()
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}
