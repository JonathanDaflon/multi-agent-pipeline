import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { readProgressEvents } from "../src/progress-board.mjs"
import { acquireEventLogDecisionLock } from "../src/core/decision-writer.mjs"
import {
  claimSeat,
  DEFAULT_SEATS,
  allowedModelsFor,
  loadSeats,
  masterNames,
  parseSeat,
  releaseSeat,
  seatIds,
  seatRoster,
  taskMasterNames,
  validate,
} from "../src/core/seats.mjs"

async function withSeatRepo(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-seats-"))
  const eventPath = join(root, "chores", "events.jsonl")
  await mkdir(join(root, "chores"), { recursive: true })
  await mkdir(join(root, "config"), { recursive: true })
  await writeFile(join(root, "config", "seats.json"), `${JSON.stringify(DEFAULT_SEATS, null, 2)}\n`)
  try { await run({ root, eventPath }) }
  finally { await rm(root, { recursive: true, force: true }) }
}

const pane = (name, paneId = `w1:${name}`, overrides = {}) => ({
  name,
  pane_id: paneId,
  agent: "opencode",
  model: "test-model",
  agent_status: "idle",
  interactive_ready: true,
  ...overrides,
})

test("validates role counts and master seat names", () => {
  assert.deepEqual(seatIds("chore"), ["chore-1", "chore-2", "chore-3"])
  assert.deepEqual(seatIds("ask"), ["ask-1"])
  assert.deepEqual(seatIds("task"), ["task-1", "task-2", "task-3"])
  assert.deepEqual(seatIds("work-manager"), ["work-manager"])
  assert.deepEqual(seatIds("task-master"), ["task-master"])
  assert.deepEqual(seatIds("arch-reviewer"), ["arch-1"])
  assert.deepEqual(allowedModelsFor("arch-1"), ["claude-fable-5-1", "claude-opus-5-5"])
  assert.deepEqual(parseSeat("chore-2"), { seat: "chore-2", role: "chore", number: 2 })
  assert.equal(parseSeat("chore-team-2"), null)
  assert.equal(parseSeat("chore-reviewer"), null)
  assert.throws(() => validate({ roles: { ...DEFAULT_SEATS.roles, "unknown-role": { seats: 1 } } }), /unknown roles/)
  assert.throws(() => validate({ roles: { ...DEFAULT_SEATS.roles, chore: { seats: 0 } } }), /at least 1/)
  assert.throws(() => validate({ roles: {
    ...DEFAULT_SEATS.roles,
    ask: { seats: 1, names: ["work-manager"] },
  } }), /numbered seat names/)
  assert.throws(() => validate({ roles: {
    ...DEFAULT_SEATS.roles,
    "work-manager": { seats: 1, names: ["shared"] },
    "task-master": { seats: 1, names: ["shared"] },
  } }), /fixed to work-manager/)
  assert.throws(() => validate({ roles: { ...DEFAULT_SEATS.roles, chore: { seats: 1, legacy_names: ["old"] } } }), /takes no legacy_names/)
  assert.throws(() => validate({ roles: { ...DEFAULT_SEATS.roles, "task-master": { seats: 1, names: ["task-master"], legacy_names: ["work-manager"] } } }), /duplicate seat name work-manager/)
})

test("master seats answer to their legacy names until the session restarts", () => {
  assert.deepEqual(masterNames(), ["work-manager", "opencode-master", "task-master", "fable"])
  assert.deepEqual(taskMasterNames(), ["task-master", "fable"])
  for (const name of ["fable", "task-master"]) {
    const roster = seatRoster([], [{ name, pane_id: "w1:p1", agent_status: "idle" }]).find((entry) => entry.seat === "task-master")
    assert.deepEqual([roster.occupant.agent_name, roster.alive], [name, true])
  }
})

test("loads the tracked seat config and builds a roster with empty seats", async () => {
  const config = await loadSeats()
  const roster = seatRoster([], [], config)
  assert.equal(roster.length, 10)
  assert.equal(roster.filter((entry) => entry.role === "chore").length, 3)
  assert.ok(roster.every((entry) => entry.occupant === null && entry.alive === false && entry.state === "unknown"))
})

test("architecture seat accepts only its configured model and Claude Team profile", async () => {
  await withSeatRepo(async ({ root, eventPath }) => {
    const listAgents = async () => []
    await assert.rejects(claimSeat({
      repoRoot: root, eventPath, seat: "arch-1", paneId: "w1:p1", profile: "claude-team", model: "other-model", listAgents,
    }), /seat arch-1 accepts only claude-fable-5-1, claude-opus-5-5/)
    await assert.rejects(claimSeat({
      repoRoot: root, eventPath, seat: "arch-1", paneId: "w1:p1", profile: "opencode", model: "claude-opus-5-5", listAgents,
    }), /seat arch-1 requires profile claude-team/)
  })
})

test("an agent already named with a seat id works without a seat event", () => {
  const roster = seatRoster([], [pane("chore-2", "w1:p2")])
  const entry = roster.find((seat) => seat.seat === "chore-2")
  assert.deepEqual(entry, {
    seat: "chore-2", role: "chore",
    occupant: { agent_name: "chore-2", pane_id: "w1:p2", profile: null, model: "test-model" },
    alive: true, state: "idle",
  })
})

test("two concurrent claims of one seat have exactly one winner", async () => {
  await withSeatRepo(async ({ root, eventPath }) => {
    const agents = [pane("chore-1", "w1:p1"), pane("chore-1-second", "w1:p2")]
    const listAgents = async () => agents
    const claims = await Promise.allSettled([
      claimSeat({ repoRoot: root, eventPath, seat: "chore-1", paneId: "w1:p1", profile: "opencode", model: "test-model", listAgents }),
      claimSeat({ repoRoot: root, eventPath, seat: "chore-1", paneId: "w1:p2", profile: "opencode", model: "test-model", listAgents }),
    ])
    assert.equal(claims.filter((result) => result.status === "fulfilled").length, 1)
    assert.equal(claims.filter((result) => result.status === "rejected").length, 1)
    const events = await readProgressEvents(eventPath)
    assert.equal(events.filter((event) => event.event_type === "seat_occupied").length, 1)
    const lockRelease = await acquireEventLogDecisionLock(eventPath)
    assert.ok(lockRelease)
    await lockRelease()
  })
})

test("claim auto-vacates a pane that is no longer in Herdr, then claims the new live occupant", async () => {
  await withSeatRepo(async ({ root, eventPath }) => {
    const oldAgents = [pane("chore-1", "w1:old")]
    await claimSeat({
      repoRoot: root, eventPath, seat: "chore-1", paneId: "w1:old", profile: "opencode", model: "old-model",
      listAgents: async () => oldAgents,
    })
    const events = await readProgressEvents(eventPath)
    const newAgent = pane("chore-1", "w1:new", { agent: "claude", model: "new-model" })
    const result = await claimSeat({
      repoRoot: root, eventPath, seat: "chore-1", paneId: "w1:new", profile: "claude-team", model: "new-model",
      listAgents: async () => [newAgent],
    })
    assert.equal(result.pane_id, "w1:new")
    const after = await readProgressEvents(eventPath)
    assert.deepEqual(after.filter((event) => ["seat_occupied", "seat_vacated"].includes(event.event_type))
      .map((event) => [event.event_type, event.pane_id || event.reason]), [
      ["seat_occupied", "w1:old"], ["seat_vacated", "pane_gone"], ["seat_occupied", "w1:new"],
    ])
    void events
  })
})

test("a live occupant blocks a different pane, and release vacates the seat", async () => {
  await withSeatRepo(async ({ root, eventPath }) => {
    await claimSeat({
      repoRoot: root, eventPath, seat: "chore-2", paneId: "w1:live", profile: "opencode", model: "test-model",
      listAgents: async () => [pane("chore-2", "w1:live")],
    })
    await assert.rejects(claimSeat({
      repoRoot: root, eventPath, seat: "chore-2", paneId: "w1:other", profile: "opencode", model: "test-model",
      listAgents: async () => [pane("chore-2", "w1:live"), pane("chore-2-new", "w1:other")],
    }), /occupied by a live pane/)
    assert.deepEqual(await releaseSeat({ repoRoot: root, eventPath, seat: "chore-2" }), { seat: "chore-2", vacated: true })
    assert.deepEqual(seatRoster(await readProgressEvents(eventPath), [pane("chore-2", "w1:live")])
      .find((entry) => entry.seat === "chore-2"), {
      seat: "chore-2", role: "chore", occupant: null, alive: false, state: "unknown",
    })
  })
})
