// The chore status table: statuses, transitions, groups, labels and one colour per state.
// Pure: no IO. Each module keeps its own membership by reading a named group below, so the
// sets stay exactly what each module used before this table existed.

// assigned and review are read aliases (CHORE_STATUS_ALIASES): stored and compared states are canonical.
export const CHORE_STATUSES = Object.freeze([
  "queued", "in_progress", "needs_review", "changes_requested", "reviewed", "blocked", "done", "cancelled",
])

export const CHORE_TRANSITIONS = Object.freeze({
  queued: ["in_progress", "blocked", "cancelled"],
  in_progress: ["needs_review", "blocked", "queued", "cancelled"],
  needs_review: ["reviewed", "changes_requested", "in_progress", "blocked", "cancelled"],
  changes_requested: ["needs_review", "blocked", "cancelled"],
  // needs_review: a merge that changed files outside its conflict resolution goes back to review.
  reviewed: ["done", "blocked", "cancelled", "needs_review"],
  // A blocker can land at any step. Once it clears, the chore returns to the step it
  // was on: in progress, or the review group (needs_review, reviewed).
  blocked: ["queued", "in_progress", "needs_review", "reviewed", "cancelled"],
  done: [],
  cancelled: [],
})

// One group per status for display: active work, review, or final.
export const CHORE_STATE_GROUP = Object.freeze({
  queued: "active",
  in_progress: "active",
  blocked: "active",
  needs_review: "review",
  changes_requested: "review",
  reviewed: "review",
  done: "final",
  cancelled: "final",
})

// Named sets the modules use. Membership is fixed here so no module changes what it counts.
export const CHORE_GROUPS = Object.freeze({
  // open-work: a chore that still holds linked work.
  open: Object.freeze(["assigned", "in_progress", "needs_review", "changes_requested", "reviewed", "blocked"]),
  // open-work: a chore whose linked work is closed.
  closed: Object.freeze(["review", "done", "cancelled"]),
  // open-work: a chore whose linked work is released when it is queued again.
  releasing: Object.freeze(["queued"]),
  // helper-loop: statuses a helper owns (its own work, rework and review waiting).
  owned: Object.freeze(["assigned", "in_progress", "needs_review", "changes_requested", "reviewed", "blocked", "review"]),
  // helper-loop: statuses that use a parallel slot.
  parallelCap: Object.freeze(["in_progress"]),
})

// Display label: "changes_requested" shows as "changes requested".
export function chorePlainLabel(status) {
  return String(status || "unknown").replace(/_/g, " ")
}

export const CHORE_STATE_LABEL = Object.freeze(Object.fromEntries(
  CHORE_STATUSES.map((status) => [status, chorePlainLabel(status)]),
))

// One colour per state. The API sends these values to the UI.
export const CHORE_STATE_COLOR = Object.freeze({
  queued: "#7f849c",
  in_progress: "#89b4fa",
  needs_review: "#cba6f7",
  changes_requested: "#b4befe",
  reviewed: "#cba6f7",
  blocked: "#f38ba8",
  done: "#a6e3a1",
  cancelled: "#7f849c",
})

export const CHORE_TONE_COLOR = Object.freeze({
  review: CHORE_STATE_COLOR.needs_review,
  changes_requested: CHORE_STATE_COLOR.changes_requested,
  progress: CHORE_STATE_COLOR.in_progress,
  blocked: CHORE_STATE_COLOR.blocked,
  open: "#a6adc8",
  queued: CHORE_STATE_COLOR.queued,
  done: CHORE_STATE_COLOR.done,
})
