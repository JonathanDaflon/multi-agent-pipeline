import { execFile } from "node:child_process"
import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

export const CONTEXT_WINDOW = 200_000
export const LONG_CONTEXT_WINDOW = 1_000_000
// Per-agent cache for the context read; one transcript or database read per agent per refresh.
export const CONTEXT_REFRESH_MS = 30_000

const defaultFs = { readdir, readFile, stat }

// Share of the window the current context fills, rounded to one decimal.
export function contextPercent({ input = 0, cacheCreation = 0, cacheRead = 0, window = CONTEXT_WINDOW } = {}) {
  const tokens = input + cacheCreation + cacheRead
  return Math.round((tokens / window) * 1000) / 10
}

// Boundaries are inclusive: 40 is green, 40.1 is yellow.
export function contextLevel(percent) {
  if (percent <= 40) return "green"
  if (percent <= 60) return "yellow"
  if (percent <= 80) return "orange"
  return "red"
}

export function contextWindowFor(model) {
  return /1m/i.test(String(model || "")) ? LONG_CONTEXT_WINDOW : CONTEXT_WINDOW
}

export function contextFromUsage({ input = 0, cacheCreation = 0, cacheRead = 0, window = CONTEXT_WINDOW } = {}) {
  const tokens = input + cacheCreation + cacheRead
  // A model id does not always say "1m"; a context larger than the standard
  // window proves the session runs on the long one.
  const effectiveWindow = tokens > CONTEXT_WINDOW && window === CONTEXT_WINDOW ? LONG_CONTEXT_WINDOW : window
  const percent = contextPercent({ input, cacheCreation, cacheRead, window: effectiveWindow })
  return { percent, level: contextLevel(percent), tokens, window: effectiveWindow }
}

// Claude Code names a project directory after the cwd, with every non-alphanumeric character as "-".
export function claudeProjectDir(cwd) {
  return String(cwd).replace(/[^a-zA-Z0-9]/g, "-")
}

// Latest assistant entry with usage, scanned from the end. Only the usage numbers and
// the model id are kept; message text is never read into the result. The newest
// usage entry decides: when one of its three counts is missing, the result is null
// rather than an older entry's numbers, and a missing count is never read as zero.
export function latestClaudeUsage(text) {
  const lines = String(text).split("\n")
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].includes('"input_tokens"')) continue
    let entry
    try { entry = JSON.parse(lines[index]) } catch { continue }
    const message = entry?.message
    if (message?.role !== "assistant" || !message.usage) continue
    const counts = {
      input: message.usage.input_tokens,
      cacheCreation: message.usage.cache_creation_input_tokens,
      cacheRead: message.usage.cache_read_input_tokens,
    }
    if (!Object.values(counts).every(Number.isFinite)) return null
    return { ...counts, model: message.model || "" }
  }
  return null
}

// The session's own transcript (<sessionId>.jsonl) when its id is known, so two sessions in one
// cwd each show their own fill. Without an id, the newest transcript in the project directory.
// An id with no matching transcript gives no data rather than another session's transcript.
export async function readClaudeContext({ configDirs = [], cwd, sessionId = null, fs = defaultFs } = {}) {
  if (!cwd) return null
  const transcripts = []
  for (const configDir of configDirs) {
    const dir = join(configDir, "projects", claudeProjectDir(cwd))
    let names = []
    try { names = await fs.readdir(dir) } catch { continue }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue
      if (sessionId && name !== `${sessionId}.jsonl`) continue
      const path = join(dir, name)
      try { transcripts.push({ path, mtimeMs: (await fs.stat(path)).mtimeMs }) } catch {}
    }
  }
  if (!transcripts.length) return null
  const newest = transcripts.reduce((best, item) => (item.mtimeMs > best.mtimeMs ? item : best))
  const usage = latestClaudeUsage(await fs.readFile(newest.path, "utf8"))
  if (!usage) return null
  return contextFromUsage({ ...usage, window: contextWindowFor(usage.model) })
}

// OpenCode keeps no model table in opencode.db, so the window is always the default.
// Only the token columns of the newest assistant message are selected. A missing
// column comes back as NULL, which prints as an empty field and fails the finite
// check below, so an absent count is never read as zero.
const OPENCODE_SESSION_ID = /^[A-Za-z0-9_]{1,64}$/

// One row of "input|cache.read|cache.write" as a context reading. An empty field is a NULL
// column, not a zero: Number("") would give 0.
async function openCodeUsageRow(dbPath, sql, run) {
  try {
    const { stdout } = await run("sqlite3", ["-readonly", "-separator", "|", dbPath, sql], { timeout: 15_000 })
    const [input, cacheRead, cacheCreation] = stdout.trim().split("|").map((field) => (field === "" ? NaN : Number(field)))
    if (![input, cacheRead, cacheCreation].every(Number.isFinite)) return null
    return contextFromUsage({ input, cacheCreation, cacheRead, window: CONTEXT_WINDOW })
  } catch {
    return null
  }
}

// The newest assistant message of one OpenCode session, by id. session_message is indexed by
// session_id and type, so this reads only that session's rows. Per-request tokens are here;
// session_v2 holds cumulative session totals.
function openCodeSessionSql(sessionId) {
  return `select json_extract(data,'$.tokens.input'),
    json_extract(data,'$.tokens.cache.read'),
    json_extract(data,'$.tokens.cache.write')
    from session_message
    where session_id='${sessionId}' and type='assistant'
    order by seq desc limit 1`
}

// The newest assistant message of the newest session in a directory (legacy session table).
function openCodeDirectorySql(cwd) {
  const directory = String(cwd).replace(/'/g, "''")
  return `select json_extract(m.data,'$.tokens.input'),
    json_extract(m.data,'$.tokens.cache.read'),
    json_extract(m.data,'$.tokens.cache.write')
    from message m
    where m.session_id=(select id from session where directory='${directory}' order by time_updated desc limit 1)
    and json_extract(m.data,'$.role')='assistant'
    order by m.time_created desc limit 1`
}

// True when the database knows this session in either table. Both lookups are by id:
// session_v2 by primary key, session_message through its session_id index.
function openCodeSessionKnownSql(sessionId) {
  return `select exists(select 1 from session_v2 where id='${sessionId}')
    or exists(select 1 from session_message where session_id='${sessionId}')`
}

// The session's own reading when its id is known and valid. A known session with no assistant
// row gives no data, and never falls back to another session in the same directory. Only an
// unknown id (or no id) reaches the directory fallback.
export async function readOpenCodeContext(dbPath, cwd, { run = execFileAsync, sessionId = null } = {}) {
  if (sessionId && OPENCODE_SESSION_ID.test(sessionId)) {
    let known
    try {
      const { stdout } = await run("sqlite3", ["-readonly", dbPath, openCodeSessionKnownSql(sessionId)], { timeout: 15_000 })
      known = stdout.trim() === "1"
    } catch {
      return null
    }
    if (known) return openCodeUsageRow(dbPath, openCodeSessionSql(sessionId), run)
  }
  if (!cwd) return null
  return openCodeUsageRow(dbPath, openCodeDirectorySql(cwd), run)
}
