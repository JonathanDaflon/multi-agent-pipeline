// `queued`: the work manager has an approved contract and the task waits for the
// task master to dispatch a helper.
export const TASK_BOARD_STAGES = Object.freeze([
  "queued",
  "working",
  "folder_review",
  "approved",
  "pr_open",
  "ci_checks",
  "coderabbit",
  "human_review",
  "merge_ready",
])

// These stages may be published to the event log. `merged` and `published`
// are bookkeeping after the board's done stage. `blocked` remains a shared
// blocker signal and is not a final task stage.
export const TASK_PROGRESS_STAGES = Object.freeze([
  ...TASK_BOARD_STAGES,
  "merged",
  "published",
  "blocked",
])

const BOARD_STAGES = new Set(TASK_BOARD_STAGES)

export function taskBoardStage(value) {
  const stage = String(value || "").trim().replace(/^['"]|['"]$/g, "")
  if (stage === "merged" || stage === "published") return "merge_ready"
  if (BOARD_STAGES.has(stage)) return stage
  if (stage === "assigned" || stage === "in_progress") return "working"
  return null
}

export function isTaskBoardDone(value) {
  return taskBoardStage(value) === "merge_ready"
}
