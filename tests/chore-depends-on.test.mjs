import assert from "node:assert/strict"
import test from "node:test"
import { parseChoreRecord, setFields, unmetDependencies } from "../src/core/chore-record.mjs"
import { nextHelperAction } from "../src/helper-loop.mjs"
import { layerHealth } from "../src/layer-health.mjs"

const repoRoot = "/repo"
const chore = (slug, status, depends_on = []) => ({ slug, status, depends_on, created_at: "2026-10-28T10:00:00Z", scope: "qa-dashboard" })

test("depends_on defaults to empty and parses as a flow list", () => {
  const plain = parseChoreRecord("status: queued\nrequest: x\n", "plain")
  assert.deepEqual(plain.depends_on, [])
  const linked = parseChoreRecord('status: queued\ndepends_on: ["agent-seats", "merge-gate-wait"]\nrequest: x\n', "linked")
  assert.deepEqual(linked.depends_on, ["agent-seats", "merge-gate-wait"])
  const broken = parseChoreRecord("status: queued\ndepends_on: agent-seats\nrequest: x\n", "broken")
  assert.deepEqual(broken.depends_on, [])
})

test("setFields writes depends_on as a JSON flow list that parses back", () => {
  const text = setFields("status: queued\nrequest: x\n", { depends_on: ["agent-seats"] })
  assert.match(text, /^depends_on: \["agent-seats"\]$/m)
  assert.deepEqual(parseChoreRecord(text, "wip").depends_on, ["agent-seats"])
  assert.deepEqual(parseChoreRecord(setFields(text, { depends_on: [] }), "wip").depends_on, [])
})

test("a dependency counts as met only when done or cancelled; a missing record is not done", () => {
  const chores = [chore("done-one", "done"), chore("cancelled-one", "cancelled"), chore("open-one", "queued")]
  assert.deepEqual(unmetDependencies(chore("a", "queued", ["done-one", "cancelled-one"]), chores), [])
  assert.deepEqual(unmetDependencies(chore("a", "queued", ["open-one", "gone"]), chores), ["open-one", "gone"])
})

test("helper-next skips a queued chore while a dependency is open and keeps its queue position", () => {
  const chores = [chore("router", "queued", ["agent-seats"]), chore("agent-seats", "in_progress"), chore("other", "queued")]
  const action = nextHelperAction({ agentName: "chore-1", chores, events: [], repoRoot })
  assert.equal(action.action, "start")
  assert.equal(action.slug, "other")
})

test("helper-next starts the dependent chore once its dependency is done", () => {
  const chores = [chore("router", "queued", ["agent-seats"]), chore("agent-seats", "done")]
  const action = nextHelperAction({ agentName: "chore-1", chores, events: [], repoRoot })
  assert.equal(action.action, "start")
  assert.equal(action.slug, "router")
})

test("helper-next idles with the open dependency slugs when only waiting chores are queued", () => {
  const chores = [
    chore("router", "queued", ["agent-seats"]),
    chore("wake", "queued", ["router-idle-events", "agent-seats"]),
    chore("agent-seats", "in_progress"),
  ]
  const idle = nextHelperAction({ agentName: "chore-1", chores: chores.slice(0, 2), events: [], repoRoot })
  assert.deepEqual(idle, { action: "idle", reason: "waiting on dependencies: agent-seats, router-idle-events" })
})

test("a missing dependency record keeps the chore waiting", () => {
  const idle = nextHelperAction({ agentName: "chore-1", chores: [chore("router", "queued", ["never-written"])], events: [], repoRoot })
  assert.deepEqual(idle, { action: "idle", reason: "waiting on dependencies: never-written" })
})

test("layer-health task layer lists queued chores waiting on dependencies by id only", () => {
  const chores = [chore("router", "queued", ["agent-seats"]), chore("agent-seats", "in_progress"), chore("free", "queued")]
  const result = layerHealth("task", { chores, events: [], agents: [], now: "2026-10-28T12:00:00.000Z" })
  assert.deepEqual(result.waiting_dependencies, { count: 1, items: [{ id: "router", waiting_on: "agent-seats" }], more: 0 })
})
