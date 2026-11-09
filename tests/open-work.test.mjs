import assert from "node:assert/strict"
import test from "node:test"
import { choreOwner, openWork, openWorkByAgent } from "../src/open-work.mjs"
import { openWorkAssignments } from "../src/progress-board.mjs"

const chore = (slug, status) => ({ slug, status, title: `Chore ${slug}` })
const claim = (slug, agent, status = "in_progress", from = "queued") =>
  ({ event_type: "chore_status_changed", item_type: "chore", item_id: slug, from_status: from, status, agent })

test("chore records decide: a pull-loop claim is open work, a done record closes stale events", () => {
  const events = [
    { event_type: "helper_started", item_type: "chore", item_id: "legacy", agent_name: "old-helper", pane_id: "p9" },
    claim("pulled", "puller"),
    { event_type: "agent_status_changed", item_type: "agent", item_id: "p1", agent_name: "puller", pane_id: "p1", status: "working" },
  ]
  const open = openWork({ events, chores: [chore("pulled", "in_progress"), chore("legacy", "done")] })
  assert.deepEqual([...open.keys()], ["chore:pulled"])
  const pulled = open.get("chore:pulled")
  assert.deepEqual([pulled.assigned_agent, pulled.pane_id, pulled.title, pulled.index], ["puller", "p1", "Chore pulled", 1])
  assert.equal(choreOwner(events, "pulled"), "puller")
  assert.equal(openWorkByAgent(open, "puller").length, 1)
  assert.equal(openWorkByAgent(open, "old-helper").length, 0)
})

test("a returned review keeps the author; a queued, cancelled, or ownerless record is not open", () => {
  const events = [
    claim("loop", "author"),
    claim("loop", "author", "needs_review", "in_progress"),
    claim("loop", "reviewer", "in_progress", "needs_review"),
    claim("gone", "someone"),
  ]
  const open = openWork({ events, chores: [
    chore("loop", "in_progress"), chore("gone", "cancelled"), chore("fresh", "queued"), chore("orphan", "blocked"),
  ] })
  assert.deepEqual([...open.keys()], ["chore:loop"])
  assert.equal(open.get("chore:loop").assigned_agent, "author")
})

test("tasks and asks follow their events; chores without a record fall back to events", () => {
  const events = [
    { event_type: "work_assigned", item_type: "task", item_id: "t1", work_type: "task", work_id: "t1", assigned_agent: "worker", pane_id: "p2", title: "Task one" },
    { event_type: "work_assigned", item_type: "ask", item_id: "a1", work_type: "ask", work_id: "a1", assigned_agent: "worker" },
    { event_type: "work_completed", item_type: "ask", item_id: "a1", work_type: "ask", work_id: "a1", source_agent: "worker", status: "done" },
    { event_type: "helper_started", item_type: "chore", item_id: "recordless", agent_name: "helper", pane_id: "p3" },
  ]
  const open = openWork({ events, chores: [] })
  assert.deepEqual([...open.keys()].sort(), ["chore:recordless", "task:t1"])
  assert.equal(open.get("task:t1").title, "Task one")
  assert.deepEqual(openWorkAssignments(events, []).map((work) => work.key).sort(), ["chore:recordless", "task:t1"])
})

test("legacy task work_completed does not close a task; merge_ready stage does", () => {
  const assignment = {
    event_type: "work_assigned", item_type: "task", work_type: "task", item_id: "task-a", work_id: "task-a",
    assigned_agent: "worker-a", status: "in_progress",
  }
  const oldCompletion = {
    event_type: "work_completed", item_type: "task", work_type: "task", item_id: "task-a", work_id: "task-a",
    source_agent: "worker-a", status: "done",
  }
  const open = openWork({ events: [assignment, oldCompletion] })
  assert.equal(open.get("task:task-a")?.assigned_agent, "worker-a")

  const done = openWork({ events: [assignment, oldCompletion, {
    event_type: "progress", item_type: "task", work_type: "task", item_id: "task-a", work_id: "task-a",
    source_agent: "task-master", status: "merge_ready",
  }] })
  assert.equal(done.has("task:task-a"), false)
})

test("a move back to queued releases the chore: the prior agent is no longer linked", () => {
  const events = [
    { event_type: "helper_started", item_type: "chore", item_id: "stopped", agent_name: "old-helper", pane_id: "p9" },
    { event_type: "work_assigned", item_type: "chore", item_id: "stopped", work_type: "chore", work_id: "stopped", assigned_agent: "old-helper" },
    claim("stopped", "old-helper", "in_progress", "assigned"),
    claim("stopped", null, "queued", "in_progress"),
  ]
  const open = openWork({ events, chores: [chore("stopped", "queued")] })
  assert.deepEqual([...open.keys()], [])
  assert.equal(choreOwner(events, "stopped"), null)
  assert.equal(openWorkByAgent(open, "old-helper").length, 0)

  // A later claim by someone else links the new agent only.
  const reclaimed = [...events, claim("stopped", "new-helper")]
  const again = openWork({ events: reclaimed, chores: [chore("stopped", "in_progress")] })
  assert.equal(again.get("chore:stopped").assigned_agent, "new-helper")
  assert.equal(choreOwner(reclaimed, "stopped"), "new-helper")
})
