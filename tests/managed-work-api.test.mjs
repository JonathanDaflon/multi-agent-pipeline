import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { appendManagedEvent } from "../src/core/event-types.mjs"
import { recordDecisionLocked } from "../src/core/decision-writer.mjs"
import { buildManagedWorkPayload, handleManagedWorkDecision } from "../src/managed-work-api.mjs"

async function withLog(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-managed-api-test-"))
  try { await run(join(root, "chores", "events.jsonl")) }
  finally { await rm(root, { recursive: true, force: true }) }
}

const needs = (eventPath, work_id = "w1") => appendManagedEvent({
  event_type: "needs_human", work_id, reason: "pick one", proposed_answer: "yes", kind: "decision", source_agent: "master",
}, { eventPath })

const body = (version, extra = {}) => ({ decision_id: "d1", work_id: "w1", status: "approved", body: null, version, ...extra })

test("GET payload lists plain items and counts", async () => {
  await withLog(async (eventPath) => {
    await needs(eventPath)
    const payload = await buildManagedWorkPayload({ eventPath })
    assert.equal(payload.counts.pending, 1)
    assert.equal(payload.items[0].work_id, "w1")
    assert.equal(payload.items[0].summary, "pick one | yes")
    assert.ok(payload.items[0].created_at)
    assert.deepEqual(Object.keys(payload).sort(), ["counts", "deferred", "friction", "generated_at", "items", "proposals"])
  })
})

test("decision succeeds, is idempotent, and closes the item", async () => {
  await withLog(async (eventPath) => {
    await needs(eventPath)
    const { items: [item] } = await buildManagedWorkPayload({ eventPath })
    let changed = 0
    const staged = []
    const opts = { eventPath, onChanged: () => changed++, stage: async (value) => staged.push(value) }
    const first = await handleManagedWorkDecision(body(item.version), opts)
    assert.equal(first.status, 200)
    assert.equal(first.body.ok, true)
    assert.ok(first.body.event_id)
    assert.equal(changed, 1)
    assert.deepEqual(staged, [{ decision_id: "d1", work_id: "w1", status: "approved" }])
    const again = await handleManagedWorkDecision(body(item.version), opts)
    assert.equal(again.status, 200)
    assert.equal(again.body.duplicate, true)
    assert.equal(again.body.event_id, first.body.event_id)
    assert.equal(changed, 1)
    assert.equal((await buildManagedWorkPayload({ eventPath })).counts.pending, 0)
    const second = await handleManagedWorkDecision(body(item.version, { decision_id: "d2" }), opts)
    assert.equal(second.status, 409)
    assert.equal(second.body.reason, "already_decided")
  })
})

test("stale version, unknown item, and bad input", async () => {
  await withLog(async (eventPath) => {
    await needs(eventPath)
    const stale = await handleManagedWorkDecision(body("nope"), { eventPath })
    assert.equal(stale.status, 409)
    assert.equal(stale.body.reason, "stale")
    assert.ok(stale.body.current_version)
    const unknown = await handleManagedWorkDecision(body("v", { work_id: "zzz" }), { eventPath })
    assert.equal(unknown.status, 409)
    assert.equal(unknown.body.reason, "unknown_item")
    for (const bad of [body("v", { status: "maybe" }), body("v", { decision_id: "" }), null, "text"]) {
      assert.equal((await handleManagedWorkDecision(bad, { eventPath })).status, 400)
    }
  })
})

test("staging failure does not fail the request", async () => {
  await withLog(async (eventPath) => {
    await needs(eventPath)
    const { items: [item] } = await buildManagedWorkPayload({ eventPath })
    const result = await handleManagedWorkDecision(body(item.version), { eventPath, stage: async () => { throw new Error("no pane") } })
    assert.equal(result.status, 200)
  })
})

test("deferred decisions appear in deferred, not items", async () => {
  await withLog(async (eventPath) => {
    await needs(eventPath)
    const { items: [item] } = await buildManagedWorkPayload({ eventPath })
    const res = await handleManagedWorkDecision(body(item.version, { status: "deferred" }), { eventPath })
    assert.equal(res.status, 200)
    const payload = await buildManagedWorkPayload({ eventPath })
    assert.deepEqual([payload.counts.pending, payload.counts.deferred], [0, 1])
    assert.equal(payload.deferred[0].work_id, "w1")
    assert.ok(payload.deferred[0].decided_at)
  })
})

test("decision_id reuse with another status returns 409 decision_id_conflict", async () => {
  await withLog(async (eventPath) => {
    await needs(eventPath)
    const { items: [item] } = await buildManagedWorkPayload({ eventPath })
    await handleManagedWorkDecision(body(item.version), { eventPath })
    const clash = await handleManagedWorkDecision(body(item.version, { status: "rejected" }), { eventPath })
    assert.equal(clash.status, 409)
    assert.equal(clash.body.reason, "decision_id_conflict")
  })
})

test("a decided proposal frees the cap", async () => {
  await withLog(async (eventPath) => {
    const base = { event_type: "proposal", state: "proposed", layer: "work", evidence: ["e1"], cheapest_alternative: "x", expected_effect: "y", source_agent: "a" }
    for (const id of ["p1", "p2", "p3"]) await appendManagedEvent({ ...base, proposal_id: id, recurrence_key: `k-${id}` }, { eventPath })
    const before = await buildManagedWorkPayload({ eventPath })
    assert.equal(before.counts.proposals, 3)
    const p1 = before.proposals.find((proposal) => proposal.proposal_id === "p1")
    const res = await handleManagedWorkDecision(body(p1.version, { work_id: "p1" }), { eventPath })
    assert.equal(res.status, 200)
    const after = await buildManagedWorkPayload({ eventPath })
    assert.equal(after.counts.proposals, 2)
    assert.equal(after.proposals.find((proposal) => proposal.proposal_id === "p1").state, "promoted")
    const again = await handleManagedWorkDecision(body(p1.version, { work_id: "p1", decision_id: "d2" }), { eventPath })
    assert.equal(again.body.reason, "already_decided")
  })
})

test("two concurrent locked decisions: exactly one wins", async () => {
  await withLog(async (eventPath) => {
    await needs(eventPath)
    const { items: [item] } = await buildManagedWorkPayload({ eventPath })
    const make = (decision_id) => recordDecisionLocked({
      eventPath, sourceAgent: "user",
      decision: { event_type: "decision", decision_id, work_id: "w1", status: "approved", body: null, version: item.version },
    })
    const results = await Promise.all([make("da"), make("db")])
    assert.equal(results.filter((result) => result.ok).length, 1)
    assert.equal(results.find((result) => !result.ok).reason, "already_decided")
  })
})
