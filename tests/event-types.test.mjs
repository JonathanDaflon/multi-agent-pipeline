import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { appendManagedEvent, MANAGED_EVENT_TYPES, validateEvent } from "../src/core/event-types.mjs"

const valid = {
  task_ready: { task_id: "t1" },
  unit_started: { task_id: "t1", unit_id: "u1" },
  scope_drift: { task_id: "t1", finding: "extra package", why: "unrelated", evidence: ["abc"], blocks_original_goal: false, kind: "adjacent" },
  needs_human: { work_id: "w1", reason: "pick one", proposed_answer: "fold in", kind: "decision" },
  decision: { decision_id: "d1", work_id: "w1", status: "approved", body: null, version: "v1" },
  unit_merged: { task_id: "t1", unit_id: "u1" },
  task_status_derived: { task_id: "t1", status: "in_review" },
  seat_occupied: { seat: "chore-1", agent_name: "chore-1", pane_id: "w1:p1", profile: "opencode", model: "test-model" },
  seat_vacated: { seat: "chore-1", reason: "released" },
  seat_profile_confirmed: { seat: "chore-1", pane_id: "w1:p1", profile: "claude-team", config_dir: "~/.claude-team", claude_pid: "4242" },
  tracker_write_done: { task_id: "t1", action: "move_status" },
  tracker_write_failed: { task_id: "t1", action: "move_status", error: "timeout" },
  friction: { class: "rework", layer: "task", item_id: "t1", recurrence_key: "k1", cost: { interruptions: 1, minutes: 5 } },
  proposal: {
    proposal_id: "p1", state: "proposed", layer: "work", recurrence_key: "k1", evidence: ["e1"],
    cheapest_alternative: "change a rule", expected_effect: "fewer pings", priority: null,
  },
}

test("every managed type has an accepted example", () => {
  assert.deepEqual(Object.keys(valid).sort(), [...MANAGED_EVENT_TYPES].sort())
  for (const [event_type, fields] of Object.entries(valid)) {
    assert.deepEqual(validateEvent({ event_type, ...fields }), { ok: true, errors: [] }, event_type)
  }
})

test("rejects missing required fields for every type", () => {
  for (const [event_type, fields] of Object.entries(valid)) {
    for (const field of Object.keys(fields)) {
      if (["body", "priority", "cost", "config_dir", "claude_pid"].includes(field)) continue
      const { [field]: _removed, ...rest } = fields
      assert.equal(validateEvent({ event_type, ...rest }).ok, false, `${event_type} without ${field}`)
    }
  }
})

test("rejects bad enums and unknown types", () => {
  assert.equal(validateEvent({ event_type: "nope" }).ok, false)
  assert.equal(validateEvent({ event_type: "decision", ...valid.decision, status: "maybe" }).ok, false)
  assert.equal(validateEvent({ event_type: "friction", ...valid.friction, class: "other" }).ok, false)
  assert.equal(validateEvent({ event_type: "proposal", ...valid.proposal, layer: "helper" }).ok, false)
  assert.equal(validateEvent({ event_type: "proposal", ...valid.proposal, evidence: [] }).ok, false)
  assert.equal(validateEvent({ event_type: "friction", ...valid.friction, cost: { minutes: -1 } }).ok, false)
})

test("rejects restricted field names, sensitive text, html, and long text", () => {
  for (const key of ["tracker_body", "comment", "customer_name"]) {
    assert.equal(validateEvent({ event_type: "task_ready", ...valid.task_ready, [key]: "x" }).ok, false, key)
  }
  assert.equal(validateEvent({ event_type: "friction", ...valid.friction, cost: { comment: 1 } }).ok, false)
  assert.equal(validateEvent({ event_type: "needs_human", ...valid.needs_human, reason: "mail a@b.com" }).ok, false)
  assert.equal(validateEvent({ event_type: "needs_human", ...valid.needs_human, reason: "<b>hi</b>" }).ok, false)
  assert.equal(validateEvent({ event_type: "needs_human", ...valid.needs_human, reason: "x".repeat(301) }).ok, false)
})

test("appendManagedEvent writes one line with reader base fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qa-event-types-"))
  try {
    const eventPath = join(dir, "chores", "events.jsonl")
    const event = await appendManagedEvent({ event_type: "task_ready", ...valid.task_ready, source_agent: "task-master" }, { eventPath })
    const lines = (await readFile(eventPath, "utf8")).trimEnd().split("\n")
    assert.equal(lines.length, 1)
    assert.equal(JSON.parse(lines[0]).event_id, event.event_id)
    assert.equal(event.work_id, "t1")
    await assert.rejects(appendManagedEvent({ event_type: "task_ready", task_id: "t1" }, { eventPath }), /source_agent/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
