export { PROTECTED_PANE_ID } from "../core/protected-pane.mjs"
export const HELPER_WAKE_MIN_INTERVAL_MS = 10_000
export const HELPER_WAKE_INTERVAL_MS = 60_000
export const HELPER_WAKE_MAX_INTERVAL_MS = 5 * 60_000
// Machine-wide load, not ours. A busy Mac (WindowServer, Zoom, Chrome) sits near 0.8
// per core for hours, which starved every wake. 1.5 still defers when the box is truly overloaded.
export const HELPER_WAKE_CPU_THRESHOLD = 1.5
export const HELPER_WAKE_COOLDOWN_MS = 10 * 60_000
export const HELPER_KINDS = new Set(["opencode", "claude"])
export const ACTIONS = new Set(["start", "resume", "review", "merge"])
export const MASTER_BLOCKERS = new Set(["task-master", "user", "host"])
export const NON_HELPER_SOURCES = new Set([
  "task-master", "claude-master", "opencode-master", "work-manager", "fable", "helper-wake", "chore-record", "herdr-sync", "user",
])
