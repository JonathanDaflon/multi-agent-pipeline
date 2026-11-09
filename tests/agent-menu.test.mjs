import assert from "node:assert/strict"
import test from "node:test"
import { agentMenuGroups, agentPillText, agentRowModel, agentStateDot, workLinkFor } from "../src/agent-menu.mjs"
import { SEAT_SECTIONS, seatRow, seatSections } from "../src/seat-sidebar.mjs"

test("groups helpers under MASTERS, CHORE, ASK, TASK with counts and drops empty groups", () => {
  const groups = agentMenuGroups([
    { name: "task-10", pool: "task", number: 10 },
    { name: "chore-team-3", pool: "chore", number: 3 },
    { name: "chore-10", pool: "chore", number: 10 },
    { name: "chore-2", pool: "chore", number: 2 },
    { name: "fable", pool: "master", number: null },
    { name: "ask-1", pool: "ask", number: 1 },
  ])
  assert.deepEqual(groups.map(({ label, count, agents }) => ({ label, count, names: agents.map((agent) => agent.name) })), [
    { label: "MASTERS", count: 1, names: ["fable"] },
    { label: "CHORE", count: 3, names: ["chore-2", "chore-10", "chore-team-3"] },
    { label: "ASK", count: 1, names: ["ask-1"] },
    { label: "TASK", count: 1, names: ["task-10"] },
  ])
})

test("orders each group by number, opencode before team, and puts legacy names last", () => {
  const groups = agentMenuGroups([
    { name: "chore-team-1", pool: "chore" },
    { name: "chore-reviewer", pool: "chore" },
    { name: "chore-10", pool: "chore" },
    { name: "chore-2", pool: "chore" },
  ])
  assert.deepEqual(groups[0].agents.map((agent) => agent.name), ["chore-2", "chore-10", "chore-team-1", "chore-reviewer"])
})

test("falls back to the name when pool is missing and keeps unknown pools in OTHER", () => {
  const groups = agentMenuGroups([{ name: "chore-4" }, { name: "gpt-luna-6" }])
  assert.deepEqual(groups.map(({ label, count }) => ({ label, count })), [
    { label: "CHORE", count: 1 },
    { label: "OTHER", count: 1 },
  ])
})

test("maps agent state to one dot tone, with starting or unknown for unknown state", () => {
  assert.deepEqual(agentStateDot({ agent_state: "active" }), { tone: "working", tooltip: "working" })
  assert.deepEqual(agentStateDot({ herdr_status: "working" }), { tone: "working", tooltip: "working" })
  assert.deepEqual(agentStateDot({ herdr_status: "idle" }), { tone: "idle", tooltip: "idle" })
  assert.deepEqual(agentStateDot({ herdr_status: "done" }), { tone: "idle", tooltip: "idle" })
  assert.deepEqual(agentStateDot({ herdr_status: "blocked" }), { tone: "blocked", tooltip: "blocked" })
  assert.deepEqual(agentStateDot({ herdr_status: "starting" }), { tone: "unknown", tooltip: "starting or unknown" })
  assert.deepEqual(agentStateDot({}), { tone: "unknown", tooltip: "starting or unknown" })
  assert.notEqual(agentStateDot({}).tooltip.toUpperCase(), "UNKNOWN")
})

test("pill shows profile and short model, and drops empty parts", () => {
  assert.equal(agentPillText({ model: "openai/gpt-6-luna" }, "OpenCode"), "OpenCode gpt-6-luna")
  assert.equal(agentPillText({}, "OpenCode"), "OpenCode")
  assert.equal(agentPillText({}, null), "")
})

test("row model uses the display name and the full name as tooltip, with no role or profile line", () => {
  const row = agentRowModel({
    name: "chore-team-3",
    display: "chore team 3",
    role: "implementer",
    herdr_status: "idle",
    model: "claude-haiku-5-5",
  }, "Claude Team")
  assert.deepEqual(row, {
    name: "chore team 3",
    title: "chore team 3",
    dot: { tone: "idle", tooltip: "idle" },
  })
})

test("links an agent to its work item with the item status tone", () => {
  const items = [
    { id: "chore:api-host-check", type: "chore", status: "needs_review" },
    { id: "chore:agent-menu-by-type", type: "chore", status: "in_progress" },
    { id: "chore:ready", type: "chore", status: "merge_ready" },
    { id: "chore:stuck", type: "chore", status: "blocked" },
  ]
  const work = (key, title) => ({ assigned_work_key: key, assigned_work_type: "chore", assigned_work_id: key.slice(6), assigned_work_title: title })

  assert.deepEqual(workLinkFor(work("chore:api-host-check", "Host check"), items), {
    key: "chore:api-host-check", type: "CHORE", label: "Host check", status: "needs review", tone: "review",
  })
  assert.equal(workLinkFor(work("chore:agent-menu-by-type"), items).tone, "progress")
  assert.equal(workLinkFor(work("chore:ready"), items).tone, "done")
  assert.equal(workLinkFor(work("chore:stuck"), items).tone, "blocked")
})

test("shows no link when the agent has no work, and an open tone when the item is not on the board", () => {
  assert.equal(workLinkFor({}, []), null)
  assert.equal(workLinkFor(null, []), null)
  assert.deepEqual(workLinkFor({ assigned_work_key: "chore:gone", assigned_work_type: "chore", assigned_work_id: "gone" }, []), {
    key: "chore:gone", type: "CHORE", label: "gone", status: "", tone: "open",
  })
})

test("an empty seat shows its id, a hollow dot, and the word empty", () => {
  const row = seatRow({ seat: "chore-3", role: "chore", occupant: null, alive: false, state: "unknown" })
  assert.deepEqual([row.label, row.status, row.dot, row.text], ["chore-3", "empty", "hollow", "empty"])
  assert.equal(row.occupied, false)
})

test("an occupied seat shows the occupant name only when it differs from the seat", () => {
  const legacy = seatRow({ seat: "chore-1", role: "chore", occupant: { agent_name: "chore-team-old", pane_id: "p1", profile: "claude-team", model: "sonnet" }, alive: true, state: "idle" })
  assert.equal(legacy.displayName, "chore-team-old")
  assert.equal(legacy.dot, "grey")
  assert.equal(legacy.profile, "claude-team")
  const named = seatRow({ seat: "chore-2", role: "chore", occupant: { agent_name: "chore-2", pane_id: "p2", profile: "opencode", model: "m" }, alive: true, state: "active" })
  assert.equal(named.displayName, null)
  assert.equal(named.dot, "blue")
})

test("blocked seats are red; starting and unknown seats are neutral with a tooltip", () => {
  const blocked = seatRow({ seat: "task-1", role: "task", occupant: { agent_name: "task-1", pane_id: "p1" }, alive: true, state: "waiting-for-you" })
  assert.deepEqual([blocked.dot, blocked.tooltip], ["red", "blocked"])
  const starting = seatRow({ seat: "task-2", role: "task", occupant: { agent_name: "task-2", pane_id: "p2" }, alive: true, state: "starting" })
  assert.deepEqual([starting.dot, starting.tooltip], ["neutral", "starting"])
  const unknown = seatRow({ seat: "task-3", role: "task", occupant: { agent_name: "task-3", pane_id: "p3" }, alive: true, state: "unknown" })
  assert.deepEqual([unknown.dot, unknown.tooltip], ["neutral", "starting or unknown"])
})

test("a seat whose pane is gone shows gone in red and is not counted as occupied", () => {
  const row = seatRow({ seat: "chore-2", role: "chore", occupant: { agent_name: "chore-2", pane_id: "p2" }, alive: false, state: "unknown" })
  assert.deepEqual([row.status, row.text, row.dot, row.occupied], ["gone", "gone", "red", false])
})

test("sections keep the fixed order and count occupied over total seats", () => {
  const roster = [
    { seat: "work-manager-1", role: "work-manager", occupant: null, alive: false, state: "unknown" },
    { seat: "chore-1", role: "chore", occupant: { agent_name: "chore-1", pane_id: "p1" }, alive: true, state: "idle" },
    { seat: "chore-2", role: "chore", occupant: null, alive: false, state: "unknown" },
    { seat: "chore-3", role: "chore", occupant: null, alive: false, state: "unknown" },
  ]
  const sections = seatSections(roster)
  assert.deepEqual(sections.map((section) => section.role), SEAT_SECTIONS.map((section) => section.role))
  const chore = sections.find((section) => section.role === "chore")
  assert.equal(chore.count, "1/3")
  assert.equal(sections.find((section) => section.role === "ask").count, "0/0")
})
