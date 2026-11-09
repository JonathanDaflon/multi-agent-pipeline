// Task status model and the map to external tracker statuses.
//
// Local status lives in task.yaml. The tracker status lives in the snapshot.
// config/status-map.json says which tracker status each local status expects
// and whether the move is automatic or needs the user's approval.

import { readFile } from "node:fs/promises"

// The one ordered list of local task statuses. Board stages are also listed in
// src/task-stages.mjs. `approved` is the user's gate between folder review and PR
// opening; it is a board stage, but not a branch work-unit stage.
export const LOCAL_TASK_STATUSES = Object.freeze([
  "queued",
  "working",
  "folder_review",
  "approved",
  "pr_open",
  "ci_checks",
  "coderabbit",
  "human_review",
  "merge_ready",
  "merged",
  "published",
])

// Stages of one work unit (one branch plus its PR).
export const UNIT_STAGES = Object.freeze([
  "working",
  "pr_open",
  "ci_checks",
  "coderabbit",
  "human_review",
  "merged",
])

export const MAP_MODES = Object.freeze(["auto", "approval"])

// A unit is `{ stage, failing? }` or a bare stage string. A failing unit goes
// back to working. The task sits at the earliest unit stage. No units means
// working. All units merged means merged.
export function deriveTaskStatus(units) {
  if (!Array.isArray(units) || units.length === 0) return "working"
  let earliest = UNIT_STAGES.length
  for (const unit of units) {
    const stage = typeof unit === "string" ? unit : unit?.stage
    const index = UNIT_STAGES.indexOf(stage)
    if (index === -1) throw new Error(`unknown unit stage: ${stage}`)
    const failing = typeof unit === "object" && unit !== null && unit.failing === true
    earliest = Math.min(earliest, failing ? 0 : index)
  }
  return UNIT_STAGES[earliest]
}

// The map is `{ note?, statuses: [{ local, tracker_status, mode }] }`.
// Throws on the first problem.
export function validateStatusMap(map) {
  if (!map || typeof map !== "object" || !Array.isArray(map.statuses)) throw new Error("status map needs a statuses list")
  const seen = new Set()
  for (const entry of map.statuses) {
    if (!entry || typeof entry !== "object") throw new Error("status map entry must be an object")
    if (!LOCAL_TASK_STATUSES.includes(entry.local)) throw new Error(`unknown local status: ${entry.local}`)
    if (seen.has(entry.local)) throw new Error(`duplicate local status: ${entry.local}`)
    seen.add(entry.local)
    if (!MAP_MODES.includes(entry.mode)) throw new Error(`invalid mode for ${entry.local}: ${entry.mode}`)
    const name = entry.tracker_status
    if (name !== null && (typeof name !== "string" || !name.trim())) throw new Error(`invalid tracker_status for ${entry.local}`)
  }
  return map
}

export async function loadStatusMap(path = new URL("../../config/status-map.json", import.meta.url)) {
  return validateStatusMap(JSON.parse(await readFile(path, "utf8")))
}

function entryFor(localStatus, map) {
  return map.statuses.find((entry) => entry.local === localStatus) || null
}

// Mapped tracker names in local order, without repeats. A name shared by
// neighbouring local statuses is one step.
function trackerSteps(map) {
  const steps = []
  for (const local of LOCAL_TASK_STATUSES) {
    const name = entryFor(local, map)?.tracker_status
    if (name && !steps.includes(name)) steps.push(name)
  }
  return steps
}

export function expectedTrackerStatus(localStatus, map) {
  const entry = entryFor(localStatus, map)
  return {
    tracker_status: entry?.tracker_status ?? null,
    mode: entry?.mode ?? "approval",
    allowed_backwards: false,
  }
}

// in_sync: the tracker is where the map expects.
// lagging: the tracker is one mapped step behind, or further behind and the move
//   needs approval.
// diverged: the tracker is anywhere else, including ahead of local.
// unmapped: the local status has no tracker name, or the tracker status is null.
export function syncState(localStatus, trackerStatus, map) {
  const { tracker_status: expected, mode } = expectedTrackerStatus(localStatus, map)
  if (expected === null || trackerStatus == null) return "unmapped"
  if (trackerStatus === expected) return "in_sync"
  const steps = trackerSteps(map)
  const current = steps.indexOf(trackerStatus)
  const target = steps.indexOf(expected)
  if (current === -1) return "diverged"
  if (current === target - 1) return "lagging"
  if (current < target && mode === "approval") return "lagging"
  return "diverged"
}

// The next tracker write, or null. Null when the tracker is already there, when the
// move goes backwards, or when the current tracker status is not in the map.
export function nextTrackerMove(localStatus, currentTrackerStatus, map) {
  const { tracker_status: to, mode } = expectedTrackerStatus(localStatus, map)
  if (to === null || currentTrackerStatus === to) return null
  const steps = trackerSteps(map)
  const current = steps.indexOf(currentTrackerStatus)
  if (current === -1 || current > steps.indexOf(to)) return null
  return { to, mode }
}
