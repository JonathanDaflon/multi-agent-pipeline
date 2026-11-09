import assert from "node:assert/strict"
import test from "node:test"
import { canonicalChoreStatus, parseChoreRecord } from "../src/core/chore-record.mjs"

test("assigned and review read as in_progress and needs_review; other statuses are unchanged", () => {
  assert.equal(canonicalChoreStatus("assigned"), "in_progress")
  assert.equal(canonicalChoreStatus("review"), "needs_review")
  assert.equal(canonicalChoreStatus("queued"), "queued")
  assert.equal(canonicalChoreStatus("constructor"), "constructor")
  assert.equal(canonicalChoreStatus(null), null)
})

test("a record that still says assigned or review parses with the canonical status", () => {
  const record = (status) => parseChoreRecord(`kind: chore\nstatus: ${status}\nrequest: Alias check\n`, "alias-check")
  assert.equal(record("assigned").status, "in_progress")
  assert.equal(record("review").status, "needs_review")
  assert.equal(record("reviewed").status, "reviewed")
})
