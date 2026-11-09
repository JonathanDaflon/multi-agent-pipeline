import assert from "node:assert/strict"
import test from "node:test"
import { applyDecision, deferredItems, frictionRecurrence, pendingItems, proposalCap } from "../src/core/managed-work.mjs"

const needs = (work_id, extra = {}) => ({
  event_id: `n-${work_id}`, event_type: "needs_human", work_id, reason: "pick", proposed_answer: "yes", kind: "decision", ...extra,
})
const proposal = (proposal_id, extra = {}) => ({
  event_id: `e-${proposal_id}-${extra.state || "proposed"}`, event_type: "proposal", proposal_id, state: "proposed", layer: "work",
  recurrence_key: `key-${proposal_id}`, expected_effect: "fewer pings", cheapest_alternative: "do nothing", ...extra,
})
const decide = (work_id, version, decision_id = "d1") => ({
  event_type: "decision", decision_id, work_id, status: "approved", body: null, version,
})

test("pendingItems lists needs_human and proposed items without a decision", () => {
  const events = [needs("w1"), needs("w2"), proposal("p1"), proposal("p2"), proposal("p2", { state: "promoted" })]
  const items = pendingItems(events)
  assert.deepEqual(items.map((item) => item.id).sort(), ["p1", "w1", "w2"])
  assert.equal(items.find((item) => item.id === "p1").kind, "proposal")
  assert.equal(items.find((item) => item.id === "w1").kind, "decision")
  const again = pendingItems(events).find((item) => item.id === "w1").version
  assert.equal(again, items.find((item) => item.id === "w1").version)
  const closed = pendingItems([...events, { event_type: "decision", decision_id: "d9", work_id: "w1" }])
  assert.equal(closed.some((item) => item.id === "w1"), false)
})

test("version changes when the item event changes", () => {
  const first = pendingItems([needs("w1")])[0].version
  const second = pendingItems([needs("w1"), needs("w1", { event_id: "n2", proposed_answer: "no" })])[0].version
  assert.notEqual(first, second)
})

test("applyDecision accepts a current version and is idempotent by decision_id", () => {
  const events = [needs("w1")]
  const version = pendingItems(events)[0].version
  const decision = decide("w1", version)
  assert.deepEqual(applyDecision(events, decision), { ok: true, duplicate: false, event: decision })
  const logged = [...events, decision]
  assert.equal(applyDecision(logged, decision).duplicate, true)
  assert.equal(applyDecision(logged, decision).ok, true)
  assert.equal(applyDecision(logged, decide("w1", version, "d2")).reason, "already_decided")
})

test("applyDecision rejects a stale version and unknown items", () => {
  const events = [needs("w1")]
  const current = pendingItems(events)[0].version
  const result = applyDecision(events, decide("w1", "old"))
  assert.deepEqual(result, { ok: false, reason: "stale", current_version: current })
  assert.equal(applyDecision(events, decide("nope", "x")).reason, "unknown_item")
})

test("frictionRecurrence counts by key and marks autoHigh at 3", () => {
  const friction = (recurrence_key) => ({ event_type: "friction", recurrence_key })
  const result = frictionRecurrence([friction("a"), friction("a"), friction("b"), friction("a"), { event_type: "progress" }])
  assert.deepEqual(result, [
    { recurrence_key: "a", count: 3, autoHigh: true },
    { recurrence_key: "b", count: 1, autoHigh: false },
  ])
  assert.equal(frictionRecurrence([friction("a"), friction("a")])[0].autoHigh, false)
})

test("proposalCap enforces the cap and dedupes by layer and recurrence key", () => {
  const three = [proposal("p1"), proposal("p2"), proposal("p3")]
  assert.equal(proposalCap([proposal("p1")]).allowed, true)
  assert.equal(proposalCap(three).reason, "cap")
  assert.equal(proposalCap(three, 4).allowed, true)
  const dup = proposalCap(three, 5, { layer: "work", recurrence_key: "key-p2" })
  assert.deepEqual([dup.allowed, dup.reason, dup.duplicate_of], [false, "duplicate", "p2"])
  assert.equal(proposalCap(three, 5, { layer: "task", recurrence_key: "key-p2" }).allowed, true)
  // a rejected proposal frees its slot and its key
  const freed = [...three, proposal("p2", { state: "rejected" })]
  assert.equal(proposalCap(freed, 3, { layer: "work", recurrence_key: "key-p2" }).allowed, true)
})

test("decision_id reuse with different work, status or version is a conflict", () => {
  const events = [needs("w1"), needs("w2")]
  const version = pendingItems(events)[0].version
  const decision = decide("w1", version)
  const logged = [...events, decision]
  assert.equal(applyDecision(logged, decision).duplicate, true)
  assert.equal(applyDecision(logged, { ...decision, work_id: "w2" }).reason, "decision_id_conflict")
  assert.equal(applyDecision(logged, { ...decision, status: "rejected" }).reason, "decision_id_conflict")
  assert.equal(applyDecision(logged, { ...decision, version: "other" }).reason, "decision_id_conflict")
})

test("decided proposals leave the open set and free the cap", () => {
  const three = [proposal("p1"), proposal("p2"), proposal("p3")]
  const version = pendingItems(three).find((item) => item.id === "p1").version
  const result = applyDecision(three, { ...decide("p1", version), source_agent: "user" })
  assert.equal(result.proposal_event.state, "promoted")
  const after = [...three, result.event, result.proposal_event]
  assert.equal(proposalCap(after).open, 2)
  assert.equal(proposalCap(after).allowed, true)
  assert.equal(pendingItems(after).some((item) => item.id === "p1"), false)
  assert.equal(applyDecision(after, decide("p1", version, "d2")).reason, "already_decided")
  const rejected = applyDecision(three, { ...decide("p2", pendingItems(three)[1].version, "d3"), status: "rejected" })
  assert.equal(rejected.proposal_event.state, "rejected")
})

test("deferred decisions are listed apart and changes_requested stay hidden", () => {
  const events = [needs("w1"), needs("w2"), proposal("p1")]
  const [w1, w2, p1] = pendingItems(events)
  const at = (decision_id, work_id, version, status) => ({
    ...decide(work_id, version, decision_id), status, timestamp: "2026-01-01T00:00:00.000Z",
  })
  const deferredProposal = applyDecision(events, at("d3", "p1", p1.version, "deferred"))
  assert.equal(deferredProposal.proposal_event.state, "proposed")
  assert.equal(deferredProposal.proposal_event.decision_status, "deferred")
  const logged = [...events, at("d1", "w1", w1.version, "deferred"), at("d2", "w2", w2.version, "changes_requested"),
    deferredProposal.event, deferredProposal.proposal_event]
  assert.deepEqual(pendingItems(logged), [])
  const deferred = deferredItems(logged)
  assert.deepEqual(deferred.map((item) => item.id).sort(), ["p1", "w1"])
  assert.equal(deferred.find((item) => item.id === "w1").decided_at, "2026-01-01T00:00:00.000Z")
  // an agent re-emitting the item reopens it
  const reopened = pendingItems([...logged, needs("w2", { event_id: "n2b" })])
  assert.deepEqual(reopened.map((item) => item.id), ["w2"])
})
