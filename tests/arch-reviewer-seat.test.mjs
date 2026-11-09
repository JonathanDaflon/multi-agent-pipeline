import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { allowedModelsFor, claimSeat, DEFAULT_SEATS, loadSeats, parseSeat, validate } from "../src/core/seats.mjs"
import { parseChoreRecord } from "../src/core/chore-record.mjs"
import { nextHelperAction } from "../src/helper-loop.mjs"
import { wakeTargetsForEvent } from "../src/wake-router.mjs"

const repoRoot = new URL("..", import.meta.url).pathname
const subscriptions = JSON.parse(await (await import("node:fs/promises")).readFile(new URL("../config/subscriptions.json", import.meta.url), "utf8")).subscriptions

function choreYaml({ status = "needs_review", reviewTier = null } = {}) {
  return `kind: chore
created_at: "2026-10-27T01:00:00Z"
status: ${status}
blocked:
  waiting_on: null
${reviewTier ? `review_tier: "${reviewTier}"\n` : ""}request: Synthetic arch chore
profile: opencode
model: openai/gpt-6-luna
`
}

test("the arch-reviewer seat is arch-1 and takes only its two models", async () => {
  const seats = await loadSeats(join(repoRoot, "config", "seats.json"))
  assert.deepEqual(parseSeat("arch-1", seats), { seat: "arch-1", role: "arch-reviewer", number: 1 })
  assert.deepEqual(allowedModelsFor("arch-1", seats), ["claude-fable-5-1", "claude-opus-5-5"])
  assert.equal(allowedModelsFor("chore-1", seats), null)
})

test("config validation rejects an arch seat without models or with the wrong profile", () => {
  const base = structuredClone(DEFAULT_SEATS)
  assert.throws(() => validate({ roles: { ...base.roles, "arch-reviewer": { seats: 1, names: ["arch-1"], profile: "claude-team" } } }), /allowed_models/)
  assert.throws(() => validate({ roles: { ...base.roles, "arch-reviewer": { seats: 1, names: ["arch-1"], allowed_models: ["x"], profile: "opencode" } } }), /claude-team/)
})

test("a claim refuses a model outside the arch seat's list", async () => {
  const parent = await mkdtemp(join(tmpdir(), "qa-arch-seat-"))
  try {
    const live = [{ name: "arch-1", pane_id: "w9:p1", agent: "claude", agent_status: "idle" }]
    const common = { repoRoot: parent, seat: "arch-1", paneId: "w9:p1", profile: "claude-team", eventPath: join(parent, "events.jsonl"), listAgents: async () => live }
    await assert.rejects(claimSeat({ ...common, model: "claude-sonnet-5-5" }), /accepts only claude-fable-5-1, claude-opus-5-5/)
    const claimed = await claimSeat({ ...common, model: "claude-opus-5-5" })
    assert.ok(claimed)
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test("a chore record reads review_tier as normal by default, and arch when set", () => {
  assert.equal(parseChoreRecord(choreYaml(), "plain").review_tier, "normal")
  assert.equal(parseChoreRecord(choreYaml({ reviewTier: "arch" }), "design").review_tier, "arch")
})

test("helper-next offers an arch review only to the arch seat; chore seats never see it", () => {
  const chores = [parseChoreRecord(choreYaml({ reviewTier: "arch" }), "design")]
  const events = [{ event_type: "chore_status_changed", item_id: "design", status: "needs_review", agent: "chore-2" }]
  const arch = nextHelperAction({ agentName: "arch-1", repoRoot, chores, events, seats: DEFAULT_SEATS })
  assert.deepEqual([arch.action, arch.slug], ["review", "design"])
  const chore = nextHelperAction({ agentName: "chore-1", repoRoot, chores, events, seats: DEFAULT_SEATS })
  assert.equal(chore.action, "idle")
})

test("helper-next keeps normal reviews with chore seats and off the arch seat", () => {
  const chores = [parseChoreRecord(choreYaml(), "plain")]
  const events = [{ event_type: "chore_status_changed", item_id: "plain", status: "needs_review", agent: "chore-2" }]
  assert.equal(nextHelperAction({ agentName: "chore-1", repoRoot, chores, events, seats: DEFAULT_SEATS }).action, "review")
  assert.equal(nextHelperAction({ agentName: "arch-1", repoRoot, chores, events, seats: DEFAULT_SEATS }).action, "idle")
})

test("an arch review fans out to the arch seat only", () => {
  const chores = [parseChoreRecord(choreYaml({ reviewTier: "arch" }), "design")]
  const agents = [
    { name: "arch-1", pane_id: "p9", agent: "claude" },
    { name: "chore-1", pane_id: "p1", agent: "opencode" },
    { name: "chore-2", pane_id: "p2", agent: "opencode" },
  ]
  const events = [
    { event_type: "seat_occupied", seat: "arch-1", agent_name: "arch-1", pane_id: "p9", profile: "claude-team", model: "claude-opus-5-5" },
    { event_type: "seat_occupied", seat: "chore-1", agent_name: "chore-1", pane_id: "p1", profile: "opencode", model: "m" },
    { event_type: "seat_occupied", seat: "chore-2", agent_name: "chore-2", pane_id: "p2", profile: "opencode", model: "m" },
  ]
  const event = { event_type: "chore_status_changed", event_id: "arch-review", item_id: "design", status: "needs_review", agent: "chore-3" }
  const targets = wakeTargetsForEvent(event, { subscriptions, agents, events, chores, seats: DEFAULT_SEATS })
  assert.deepEqual(targets.map((target) => target.agent), ["arch-1"])
})

test("a promoted proposal wakes the arch seat", () => {
  const agents = [{ name: "arch-1", pane_id: "p9", agent: "claude" }]
  const events = [
    { event_type: "seat_occupied", seat: "arch-1", agent_name: "arch-1", pane_id: "p9", profile: "claude-team", model: "claude-opus-5-5" },
  ]
  const event = { event_type: "proposal", event_id: "prop-1", state: "promoted" }
  const targets = wakeTargetsForEvent(event, { subscriptions, agents, events, seats: DEFAULT_SEATS })
  assert.deepEqual(targets.map((target) => [target.agent, target.topic]), [["arch-1", "proposal_promoted"]])
})
