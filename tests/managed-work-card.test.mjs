import assert from "node:assert/strict"
import test from "node:test"
import { badgeTitle, buildDecisionPayload, decisionErrorMessage, deferredRow, deferredSignature, formatAge, itemSignature, shortSummary, validateDecision } from "../src/managed-work-card.mjs"

const now = Date.parse("2026-01-02T12:00:00Z")

test("formatAge uses short units", () => {
  assert.equal(formatAge("2026-01-02T11:59:50Z", now), "now")
  assert.equal(formatAge("2026-01-02T11:55:00Z", now), "5m")
  assert.equal(formatAge("2026-01-02T09:00:00Z", now), "3h")
  assert.equal(formatAge("2025-12-30T12:00:00Z", now), "3d")
  assert.equal(formatAge("bad", now), "")
})

test("shortSummary trims and collapses space", () => {
  assert.equal(shortSummary("  a   b\n c "), "a b c")
  assert.equal(shortSummary("x".repeat(10), 5), "xxxx…")
})

test("request changes needs a note", () => {
  assert.notEqual(validateDecision("changes_requested", "  "), "")
  assert.equal(validateDecision("changes_requested", "fix it"), "")
  assert.equal(validateDecision("deferred", ""), "")
  assert.notEqual(validateDecision("nope", "x"), "")
})

test("buildDecisionPayload matches the API contract", () => {
  const item = { id: "w1", version: 3 }
  assert.deepEqual(buildDecisionPayload(item, "approved", "  ", "d1"), {
    decision_id: "d1", work_id: "w1", status: "approved", body: null, version: 3,
  })
  assert.equal(buildDecisionPayload(item, "rejected", " no ", "d2").body, "no")
})

test("itemSignature changes with version", () => {
  const a = [{ id: "1", version: 1, kind: "k", summary: "s", created_at: "2026-01-02T11:00:00Z" }]
  const b = [{ ...a[0], version: 2 }]
  assert.notEqual(itemSignature(a, now), itemSignature(b, now))
})

test("decisionErrorMessage maps 400 and 409 to plain text", () => {
  assert.equal(decisionErrorMessage(400, { reason: "invalid", errors: ["version is required"] }), "version is required")
  assert.equal(decisionErrorMessage(400, { reason: "invalid" }), "invalid")
  assert.equal(decisionErrorMessage(400, null), "The decision was not valid.")
  assert.equal(decisionErrorMessage(409, { reason: "already_decided" }), "This was already decided.")
  assert.equal(decisionErrorMessage(409, { reason: "not_open" }), "This item is no longer open.")
  assert.equal(decisionErrorMessage(409, { reason: "decision_id_conflict" }), "Decision id conflict. Try again.")
  assert.equal(decisionErrorMessage(409, { reason: "unknown_item" }), "This item no longer exists.")
  assert.equal(decisionErrorMessage(500, {}), "Could not send the decision.")
  assert.ok(!decisionErrorMessage(409, { reason: "x" }).includes("{"))
})

test("deferredRow uses decided_at for age", () => {
  const entry = { id: "d1", kind: "needs_answer", summary: " a  b ", decided_at: "2026-01-02T09:00:00Z", created_at: "2025-01-01T00:00:00Z" }
  assert.deepEqual(deferredRow(entry, now), { id: "d1", kind: "needs answer", summary: "a b", age: "3h" })
})

test("deferredSignature changes with version", () => {
  const a = [{ id: "1", version: 1, kind: "k", summary: "s", decided_at: "2026-01-02T11:00:00Z" }]
  assert.notEqual(deferredSignature(a, now), deferredSignature([{ ...a[0], version: 2 }], now))
})

test("badgeTitle includes deferred count", () => {
  assert.equal(badgeTitle({ pending: 2, deferred: 3 }, 2), "2 pending, 3 deferred")
  assert.equal(badgeTitle({}, 4), "4 pending, 0 deferred")
})
