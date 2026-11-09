import assert from "node:assert/strict"
import test from "node:test"
import { CHORE_STATE_GROUP, CHORE_STATUSES } from "../src/core/chore-states.mjs"
import { FINISHED_STATUSES, REVIEW_GROUP } from "../src/progress-view.mjs"

// The UI compares normalized status keys (lowercase, no separators), as progress-view does.
const key = (status) => String(status).replace(/[^a-z]/gi, "").toLowerCase()

// Assigned and review are read aliases: records are canonicalized before the UI sees them.
const ALIASES = new Set(["assigned", "review"])

test("every core review status is in the UI review group, under the same key", () => {
  for (const status of CHORE_STATUSES) {
    if (ALIASES.has(status) || CHORE_STATE_GROUP[status] !== "review") continue
    assert.ok(REVIEW_GROUP.has(key(status)), `${status} missing from the UI review group`)
  }
})

test("every core final status is in the UI finished set, under the same key", () => {
  for (const status of CHORE_STATUSES) {
    if (CHORE_STATE_GROUP[status] !== "final") continue
    assert.ok(FINISHED_STATUSES.has(key(status)), `${status} missing from the UI finished set`)
  }
})

test("the UI review group does not claim a core active or final status", () => {
  for (const status of CHORE_STATUSES) {
    if (CHORE_STATE_GROUP[status] === "active" || CHORE_STATE_GROUP[status] === "final") {
      assert.equal(REVIEW_GROUP.has(key(status)), false, `${status} must not be in the review group`)
    }
  }
})
