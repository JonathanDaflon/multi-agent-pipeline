import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { interactiveReady, wakeExcludedNames } from "../src/helper-wake.mjs"
import { DEFAULT_SEATS } from "../src/core/seats.mjs"
import { watcherEnv } from "../src/helper-wake-restart.mjs"
import {
  isMaxPriority,
  masterSeatNames,
  pendingWakePairs,
  idleActionEvent,
  routerDeliveredForAction,
  taskMasterMessage,
  wakeTopic,
  wakeAgentEligible,
  wakePairKey,
  wakePrompt,
  wakeTargetsForEvent,
} from "../src/wake-router.mjs"

const subscriptions = JSON.parse(await readFile(new URL("../config/subscriptions.json", import.meta.url), "utf8")).subscriptions

test("masters are the master-role seats and their occupants, not names from the environment", () => {
  const roster = [
    { role: "task-master", seat: "task-master", occupant: { agent_name: "some-claude" }, alive: true },
    { role: "work-manager", seat: "work-manager", occupant: { agent_name: "opencode-master" }, alive: true },
    { role: "chore", seat: "chore-1", occupant: { agent_name: "worker-x" }, alive: true },
  ]
  const masters = masterSeatNames(roster, DEFAULT_SEATS)
  for (const name of ["fable", "some-claude", "opencode-master"]) assert.equal(masters.has(name), true, name)
  assert.equal(masters.has("worker-x"), false)
  assert.equal(masters.has("chore-1"), false)

  // The task-master seat's occupant is woken even when it is listed as a master...
  const event = {
    event_type: "progress", event_id: "q-1", item_type: "task", item_id: "86bcqueue1", status: "queued", source_agent: "opencode-master",
  }
  const agents = [{ name: "fable", agent: "claude" }, { name: "reviewer", agent: "opencode" }]
  assert.deepEqual(wakeTargetsForEvent(event, { subscriptions, agents, masterNames: new Set(["fable"]) }), [
    { event_id: "q-1", agent: "task-master", target_agent: "fable", topic: "task-master", priority: "max" },
  ])
  // ...but a helper route never picks a master.
  assert.equal(wakeAgentEligible({ name: "fable", agent: "claude" }, { masterNames: new Set(["fable"]) }), false)
})

test("the watcher never inherits the identity of the pane that starts it", () => {
  const env = watcherEnv({
    PATH: "/bin", HERDR_PANE_ID: "w4:p7", HERDR_TAB_ID: "w4:tA",
    QA_DASHBOARD_MASTER_AGENT_NAME: "fable", QA_DASHBOARD_MASTER_PROFILE: "claude-team",
  }, { repoRoot: "/repo", stateDir: "/state" })
  assert.deepEqual(env, { PATH: "/bin", HERDR_ENV: "1", QA_DASHBOARD_ROOT: "/repo", QA_DASHBOARD_STATE_DIR: "/state" })
})

test("routes review events to every eligible helper except the submitter", () => {
  const event = {
    event_type: "chore_status_changed", event_id: "review-1", item_id: "chore-a",
    status: "needs_review", agent: "submitter", source_agent: "submitter",
  }
  const agents = [
    { name: "reviewer-a", agent: "opencode" },
    { name: "reviewer-b", agent: "claude" },
    { name: "team-helper", agent: "claude", profile: "claude-team" },
    { name: "task-1", agent: "claude" },
    { name: "ask-1", agent: "opencode" },
    { name: "submitter", agent: "opencode" },
    { name: "fable", agent: "claude" },
    { name: "master", agent: "opencode" },
    { name: "protected", agent: "opencode", pane_id: "w9:p9" },
    { name: "not-helper", agent: "shell" },
  ]
  const targets = wakeTargetsForEvent(event, {
    subscriptions, agents, masterNames: ["master"],
  })
  // Team helpers review dashboard chores too; fable, masters and w9:p9 never.
  assert.deepEqual(targets, [
    { event_id: "review-1", agent: "reviewer-a", topic: "chore_status_changed" },
    { event_id: "review-1", agent: "reviewer-b", topic: "chore_status_changed" },
    { event_id: "review-1", agent: "team-helper", topic: "chore_status_changed" },
  ])
})

test("review routing excludes the submitter's seat and occupant, and keeps Claude Team seats in scope", () => {
  const event = {
    event_type: "chore_status_changed", event_id: "seat-review", item_id: "chore-a",
    status: "needs_review", agent: "chore-3", source_agent: "chore-3",
  }
  const agents = [
    { name: "legacy-chore-team", pane_id: "w1:p1", agent: "claude", agent_status: "idle" },
    { name: "team-occupant", pane_id: "w1:p2", agent: "claude", agent_status: "idle" },
    { name: "submitter", pane_id: "w1:p3", agent: "opencode", agent_status: "idle", interactive_ready: true },
  ]
  const events = [
    { event_type: "seat_occupied", seat: "chore-1", agent_name: "legacy-chore-team", pane_id: "w1:p1", profile: "claude-enterprise", model: "sonnet" },
    { event_type: "seat_occupied", seat: "chore-2", agent_name: "team-occupant", pane_id: "w1:p2", profile: "claude-team", model: "sonnet" },
    { event_type: "seat_occupied", seat: "chore-3", agent_name: "submitter", pane_id: "w1:p3", profile: "opencode", model: "gpt" },
    event,
  ]
  // The submitter's seat (chore-3) and its occupant are out. Claude Team seats stay in scope; helper-next limits their chores.
  // This fixture needs a third chore seat, so it pins a three-chore roster instead of the boot config.
  const seats = { roles: { ...DEFAULT_SEATS.roles, chore: { seats: 3 } } }
  assert.deepEqual(wakeTargetsForEvent(event, { subscriptions, agents, events, seats }), [
    { event_id: "seat-review", agent: "chore-1", target_agent: "legacy-chore-team", topic: "chore_status_changed" },
    { event_id: "seat-review", agent: "chore-2", target_agent: "team-occupant", topic: "chore_status_changed" },
  ])
})

test("arch chore reviews wake only arch-1; promoted proposals also wake that seat", () => {
  const archAgent = {
    name: "arch-1", pane_id: "w1:arch", agent: "claude", agent_status: "idle",
    interactive_ready: true, profile: "claude-team",
  }
  const agents = [archAgent, { name: "chore-1", pane_id: "w1:chore", agent: "opencode", agent_status: "idle" }]
  const events = [
    { event_type: "seat_occupied", seat: "arch-1", agent_name: "arch-1", pane_id: "w1:arch", profile: "claude-team", model: "claude-opus-5-5" },
    { event_type: "seat_occupied", seat: "chore-1", agent_name: "chore-1", pane_id: "w1:chore", profile: "opencode", model: "gpt" },
  ]
  const review = {
    event_type: "chore_status_changed", event_id: "arch-review", item_id: "arch-chore",
    status: "needs_review", agent: "author",
  }
  assert.deepEqual(wakeTargetsForEvent(review, {
    subscriptions, agents, events,
    chores: [{ slug: "arch-chore", review_tier: "arch" }],
  }), [{ event_id: "arch-review", agent: "arch-1", topic: "chore_status_changed" }])

  const promoted = {
    event_type: "proposal", event_id: "promoted-1", proposal_id: "p-1", state: "promoted", layer: "task",
  }
  assert.deepEqual(wakeTargetsForEvent(promoted, { subscriptions, agents, events }), [
    { event_id: "promoted-1", agent: "arch-1", topic: "proposal_promoted" },
  ])
  assert.equal(wakeTopic({ ...promoted, state: "proposed" }, subscriptions), "task-master")
  const prompt = wakePrompt([{ event_id: "promoted-1", topic: "proposal_promoted", event: promoted }], "/repo", "arch-1")
  assert.match(prompt, /Write its design brief into the chore request/)
  assert.match(prompt, /config\/briefings\/arch_brief\.md/)
})

test("routes owner status events to the owner in chore history, not the reviewer on the event", () => {
  const ownerEvent = {
    event_type: "chore_status_changed", event_id: "returned", item_id: "chore-a", status: "changes_requested",
    source_agent: "chore-1", agent: "chore-1", assigned_agent: "wrong-fallback",
  }
  const agents = [
    { name: "chore-1", agent: "opencode" },
    { name: "chore-2", agent: "opencode" },
    { name: "wrong-fallback", agent: "opencode" },
  ]
  const events = [
    { event_type: "chore_status_changed", item_id: "chore-a", status: "in_progress", agent: "chore-2" },
    { event_type: "chore_status_changed", item_id: "chore-a", status: "needs_review", agent: "chore-2" },
    ownerEvent,
  ]
  assert.deepEqual(wakeTargetsForEvent(ownerEvent, {
    subscriptions, agents, events, owner: "chore-2",
  }), [{ event_id: "returned", agent: "chore-2", topic: "chore_status_changed" }])

  assert.deepEqual(wakeTargetsForEvent(ownerEvent, { subscriptions, agents }), [])
})

test("routes explicit assignments and blocker clears, but not unknown owner names", () => {
  const agents = [{ name: "chore-2", agent: "opencode" }]
  assert.deepEqual(wakeTargetsForEvent({
    event_type: "work_assigned", event_id: "assigned", assigned_agent: "chore-2",
  }, { subscriptions, agents }), [
    { event_id: "assigned", agent: "chore-2", topic: "work_assigned" },
  ])
  assert.deepEqual(wakeTargetsForEvent({
    event_type: "chore_status_changed", event_id: "clear", item_id: "blocked", from_status: "blocked",
    status: "queued", assigned_agent: "missing-helper",
  }, { subscriptions, agents }), [])
  assert.deepEqual(wakeTargetsForEvent({
    event_type: "chore_status_changed", event_id: "not-clear", item_id: "blocked", from_status: "in_progress",
    status: "queued", agent: "chore-2",
  }, { subscriptions, agents }), [])
})

test("task-master subscriptions route only matching events to fable and format a short message", () => {
  const event = {
    event_type: "progress", event_id: "blocked-1", item_type: "chore", item_id: "blocked-chore",
    status: "blocked", waiting_on: "task-master", source_agent: "chore-2", summary: "Need a decision",
  }
  const agents = [{ name: "fable", agent: "claude" }, { name: "chore-2", agent: "opencode" }]
  assert.deepEqual(wakeTargetsForEvent(event, { subscriptions, agents }), [
    { event_id: "blocked-1", agent: "task-master", target_agent: "fable", topic: "task-master" },
  ])
  assert.deepEqual(wakeTargetsForEvent({ ...event, waiting_on: "user" }, { subscriptions, agents }), [])
  assert.equal(taskMasterMessage(event), "[task-master] progress blocked-chore by chore-2: Need a decision")
  assert.equal(wakePrompt([{
    event_id: event.event_id, topic: "task-master", event,
  }], "/repo", "fable"), "[task-master] progress blocked-chore by chore-2: Need a decision")
  assert.doesNotMatch(wakePrompt([{
    event_id: event.event_id, topic: "task-master", event,
  }], "/repo", "fable"), /helper-next/)
  for (const candidate of [
    { event_type: "chore_status_changed", status: "blocked" },
    { event_type: "progress", status: "blocked", waiting_on: "task-master" },
    { event_type: "ask" },
    { event_type: "needs_human" },
    { event_type: "scope_drift" },
    { event_type: "proposal", state: "proposed" },
  ]) assert.equal(wakeTopic(candidate, subscriptions), "task-master")
  assert.equal(wakeTopic({ event_type: "progress", status: "blocked", waiting_on: "user" }, subscriptions), null)
  assert.equal(wakeTopic({ event_type: "proposal", state: "rejected" }, subscriptions), null)
})

test("a queued task wakes the task master at max priority with an id-only message", () => {
  const event = {
    event_type: "progress", event_id: "queued-1", item_type: "task", work_type: "task", item_id: "86bcurwq2",
    status: "queued", source_agent: "opencode-master", summary: "Raw tracker text that must not reach Claude Team",
  }
  const agents = [{ name: "fable", agent: "claude" }]
  assert.deepEqual(wakeTargetsForEvent(event, { subscriptions, agents }), [
    { event_id: "queued-1", agent: "task-master", target_agent: "fable", topic: "task-master", priority: "max" },
  ])
  // Only tasks: a chore event with status queued does not match this subscription.
  assert.equal(wakeTopic({ event_type: "progress", item_type: "chore", status: "queued" }, subscriptions), null)
  const message = taskMasterMessage(event)
  assert.equal(message, "[task-master] TASK QUEUED 86bcurwq2 (max priority): dispatch a task helper with tasks/86bcurwq2/contract.md")
  assert.doesNotMatch(message, /Raw tracker text/)

  const pending = {
    [wakePairKey("old-blocker", "fable")]: { event_id: "old-blocker", agent: "fable", topic: "task-master", created_at: 10 },
    [wakePairKey("queued-1", "fable")]: { event_id: "queued-1", agent: "fable", topic: "task-master", priority: "max", created_at: 50 },
  }
  assert.deepEqual(pendingWakePairs(pending, "fable").map(({ event_id }) => event_id), ["queued-1", "old-blocker"])
  assert.equal(isMaxPriority(pending[wakePairKey("queued-1", "fable")]), true)
  assert.equal(isMaxPriority(pending[wakePairKey("old-blocker", "fable")]), false)
})

test("idle action wakes require a matching assigned start, rework, or resume event", () => {
  const assigned = {
    event_type: "work_assigned", event_id: "assigned-1", item_type: "chore", item_id: "assigned-chore",
    work_type: "chore", work_id: "assigned-chore", assigned_agent: "chore-2",
  }
  assert.equal(idleActionEvent([assigned], "chore-2", { action: "start", slug: "assigned-chore" }), assigned)
  assert.equal(idleActionEvent([assigned], "chore-1", { action: "start", slug: "assigned-chore" }), null)
  assert.equal(idleActionEvent([assigned], "chore-2", { action: "review", slug: "assigned-chore" }), null)
  const resumed = {
    event_type: "chore_status_changed", event_id: "resume-1", item_type: "chore", item_id: "owned-chore",
    status: "in_progress",
  }
  assert.equal(idleActionEvent([resumed], "chore-2", { action: "resume", slug: "owned-chore" }), resumed)
  assert.equal(idleActionEvent([resumed], "chore-2", {
    action: "resume", slug: "owned-chore", waiting_on: "task-master",
  }), null)
})

test("requires idle interactive helpers for delivery and groups pending events into one prompt", () => {
  const events = [{ event_type: "agent_profile_recorded", agent_name: "team", profile: "claude-team" }]
  assert.equal(wakeAgentEligible({ name: "working", agent: "opencode", agent_status: "working", interactive_ready: true }, { requireIdle: true }), false)
  assert.equal(wakeAgentEligible({ name: "not-ready", agent: "opencode", agent_status: "idle", interactive_ready: false }, { requireIdle: true }), false)
  assert.equal(wakeAgentEligible({ name: "team", agent: "claude", agent_status: "idle", interactive_ready: true }, { events, requireIdle: true }), true)
  assert.equal(wakeAgentEligible({ name: "claude-pane", agent: "claude", agent_status: "idle" }, { requireIdle: true }), true)
  assert.equal(wakeAgentEligible({
    name: "chat-helper", agent: "claude", agent_status: "idle", interactive_ready: true,
  }, { env: { QA_DASHBOARD_WAKE_EXCLUDE: "chat-helper" }, requireIdle: true }), false)
  assert.equal(interactiveReady({ agent: "claude" }), true)
  assert.equal(wakeExcludedNames({ QA_DASHBOARD_WAKE_EXCLUDE: "chat-helper" }).has("chat-helper"), true)

  const pending = {
    [wakePairKey("e2", "helper")]: { event_id: "e2", agent: "helper", topic: "work_assigned", created_at: 20 },
    [wakePairKey("e1", "helper")]: { event_id: "e1", agent: "helper", topic: "chore_status_changed", created_at: 10 },
    [wakePairKey("e3", "other")]: { event_id: "e3", agent: "other", topic: "work_assigned", created_at: 30 },
  }
  const pairs = pendingWakePairs(pending, "helper")
  assert.deepEqual(pairs.map(({ event_id }) => event_id), ["e1", "e2"])
  assert.equal(wakePrompt(pairs, "/repo", "helper"),
    "[wake] event=e1 topic=chore_status_changed, event=e2 topic=work_assigned\nRun node /repo/scripts/helper-next.mjs helper and follow its action.")
})

test("the legacy poll cycle can identify an action already delivered by the router", () => {
  const event = {
    event_type: "chore_status_changed", event_id: "review-event", item_type: "chore", item_id: "chore-a",
    status: "needs_review",
  }
  const state = { delivered: { [wakePairKey("review-event", "reviewer")]: { event_id: "review-event" } } }
  assert.equal(routerDeliveredForAction(state, [event], "reviewer", { action: "review", slug: "chore-a" }), true)
  assert.equal(routerDeliveredForAction(state, [event], "other", { action: "review", slug: "chore-a" }), false)
})
