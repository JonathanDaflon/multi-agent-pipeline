import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

// Claude Code pipes its status JSON to the statusLine command on every refresh. The rate limits in it
// are the plan's real windows, so no model call and no manual number is needed for them.
export const STATUSLINE_MAX_AGE_MS = 6 * 60 * 60_000
const WINDOWS = [["Session", "five_hour"], ["Weekly", "seven_day"]]

export function ownerFromEnvironment(env = {}) {
  return String(env.CLAUDE_CONFIG_DIR || "").replace(/\/+$/, "").endsWith(".claude-team") ? "claude-team" : "claude-enterprise"
}

// Pure: the statusLine JSON text -> { owner, windows, updated_at }, or null when there is nothing to keep.
// Only the rate-limit percents and reset times are read; no message content is kept.
export function parseStatuslineInput(text, { env = {}, now = Date.now() } = {}) {
  let input
  try { input = JSON.parse(text) } catch { return null }
  const limits = input?.rate_limits
  if (!limits || typeof limits !== "object") return null
  const windows = WINDOWS.flatMap(([label, key]) => {
    const window = limits[key]
    const percent = Number(window?.used_percentage)
    if (!window || !Number.isFinite(percent)) return []
    const resets = window.resets_at == null ? null : String(window.resets_at).slice(0, 40)
    return [{ label, percent: Math.min(100, Math.max(0, percent)), resets_at: resets }]
  })
  if (!windows.length) return null
  return { owner: ownerFromEnvironment(env), windows, updated_at: new Date(now).toISOString() }
}

// Writes the owner's entry only, keeping the other owner's entry. Atomic: a temp file, then a rename.
export async function recordStatusline({ text, env = {}, path, now = Date.now() }) {
  const parsed = parseStatuslineInput(text, { env, now })
  if (!parsed) return null
  let current = {}
  try {
    const existing = JSON.parse(await readFile(path, "utf8"))
    if (existing && typeof existing === "object" && !Array.isArray(existing)) current = existing
  } catch {}
  const { owner, ...entry } = parsed
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify({ ...current, [owner]: entry }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
  await rename(temporary, path)
  return parsed
}

// The one short line the statusLine command prints. Empty when there was nothing to record.
export function statuslineLine(parsed) {
  if (!parsed) return ""
  const name = parsed.owner === "claude-team" ? "team" : "enterprise"
  return `${name} ${parsed.windows.map((window) => `${window.label} ${Math.round(window.percent)}%`).join(" · ")}`
}

export async function readStatuslineFile(path) {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

// Fresh windows for one owner, or the stale windows marked as stale. Missing gives no windows.
export function statuslineWindows(entry, { now = Date.now() } = {}) {
  if (!entry || typeof entry !== "object" || !Array.isArray(entry.windows)) return { state: "missing" }
  const at = Date.parse(entry.updated_at)
  if (!Number.isFinite(at)) return { state: "missing" }
  const state = now - at > STATUSLINE_MAX_AGE_MS ? "stale" : "fresh"
  return { state, windows: entry.windows, updated_at: entry.updated_at }
}
