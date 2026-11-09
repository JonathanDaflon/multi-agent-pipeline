import assert from "node:assert/strict"
import test from "node:test"
import { CHORE_GROUPS, CHORE_STATE_COLOR, CHORE_STATE_GROUP, CHORE_STATE_LABEL, CHORE_STATUSES, CHORE_TRANSITIONS, CHORE_TONE_COLOR, chorePlainLabel } from "../src/core/chore-states.mjs"
import { CHORE_STATUSES as STATUSES_FROM_CHORE_STATUS, CHORE_TRANSITIONS as TRANSITIONS_FROM_CHORE_STATUS } from "../src/chore-status.mjs"

test("every status has a transition row, a group, a label and a colour", () => {
  for (const status of CHORE_STATUSES) {
    assert.ok(Array.isArray(CHORE_TRANSITIONS[status]), `${status} has a transition row`)
    assert.ok(CHORE_STATE_GROUP[status], `${status} has a group`)
    assert.ok(CHORE_STATE_LABEL[status], `${status} has a label`)
    assert.equal(CHORE_STATE_LABEL[status], chorePlainLabel(status), `${status} uses its shared label`)
    assert.match(CHORE_STATE_COLOR[status] || "", /^#[0-9a-f]{6}$/i, `${status} has a colour`)
  }
  assert.deepEqual(Object.keys(CHORE_TRANSITIONS).sort(), [...CHORE_STATUSES].sort())
  assert.deepEqual(Object.keys(CHORE_STATE_GROUP).sort(), [...CHORE_STATUSES].sort())
  assert.deepEqual(Object.keys(CHORE_STATE_LABEL).sort(), [...CHORE_STATUSES].sort())
  assert.deepEqual(Object.keys(CHORE_STATE_COLOR).sort(), [...CHORE_STATUSES].sort())
})

test("labels replace underscores so changes_requested reads as changes requested", () => {
  assert.equal(chorePlainLabel("changes_requested"), "changes requested")
  assert.equal(chorePlainLabel(""), "unknown")
})

test("display tone colors come from the chore state colors", () => {
  assert.equal(CHORE_TONE_COLOR.review, CHORE_STATE_COLOR.needs_review)
  assert.equal(CHORE_TONE_COLOR.changes_requested, CHORE_STATE_COLOR.changes_requested)
  assert.equal(CHORE_TONE_COLOR.progress, CHORE_STATE_COLOR.in_progress)
  assert.equal(CHORE_TONE_COLOR.blocked, CHORE_STATE_COLOR.blocked)
  assert.equal(CHORE_TONE_COLOR.queued, CHORE_STATE_COLOR.queued)
})

test("the status table is the one chore-status re-exports", () => {
  assert.deepEqual(STATUSES_FROM_CHORE_STATUS, CHORE_STATUSES)
  assert.equal(TRANSITIONS_FROM_CHORE_STATUS, CHORE_TRANSITIONS)
})

test("transitions are exactly the table chore-status enforced before the move", () => {
  assert.deepEqual(CHORE_TRANSITIONS, {
    queued: ["in_progress", "blocked", "cancelled"],
    in_progress: ["needs_review", "blocked", "queued", "cancelled"],
    needs_review: ["reviewed", "changes_requested", "in_progress", "blocked", "cancelled"],
    changes_requested: ["needs_review", "blocked", "cancelled"],
    reviewed: ["done", "blocked", "cancelled", "needs_review"],
    blocked: ["queued", "in_progress", "needs_review", "reviewed", "cancelled"],
    done: [],
    cancelled: [],
  })
})

test("named groups keep each module's membership exactly", () => {
  // open-work, as it was before the table: open, closed and releasing.
  assert.deepEqual([...CHORE_GROUPS.open], ["assigned", "in_progress", "needs_review", "changes_requested", "reviewed", "blocked"])
  assert.deepEqual([...CHORE_GROUPS.closed], ["review", "done", "cancelled"])
  assert.deepEqual([...CHORE_GROUPS.releasing], ["queued"])
  // helper-loop, as it was before the table: owned statuses and the parallel-cap status.
  assert.deepEqual([...CHORE_GROUPS.owned], ["assigned", "in_progress", "needs_review", "changes_requested", "reviewed", "blocked", "review"])
  assert.deepEqual([...CHORE_GROUPS.parallelCap], ["in_progress"])
})
