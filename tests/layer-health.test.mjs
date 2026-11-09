import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import test from "node:test"
import { formatLayerHealth, layerHealth, LAYER_HEALTH_MAX_CHARS } from "../src/layer-health.mjs"

const NOW = "2026-10-28T12:00:00.000Z"
const ago = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString()
const SECRET = "SECRET-REQUEST-TEXT customer-name"
const statusMap = {
  statuses: [
    { local: "working", tracker_status: "in progress", mode: "auto" },
    { local: "pr_open", tracker_status: "in review", mode: "auto" },
    { local: "merged", tracker_status: "done", mode: "auto" },
  ],
}

test("work layer reports each field", () => {
  const events = [
    { event_type: "needs_human", event_id: "e1", work_id: "w-1", kind: "decision", reason: SECRET, proposed_answer: SECRET, timestamp: ago(90) },
    { event_type: "tracker_write_failed", task_id: "T1", action: "move_status", error: SECRET, timestamp: ago(5) },
    { event_type: "tracker_write_failed", task_id: "T2", action: "move_status", error: SECRET },
    { event_type: "tracker_write_done", task_id: "T2", action: "move_status" },
  ]
  const result = layerHealth("work", {
    events,
    statusMap,
    now: NOW,
    taskFolders: [
      { task_id: "T1", status: "working", tracker_status: "in progress", has_contract: true },
      { task_id: "T2", status: "pr_open", tracker_status: "in progress", has_contract: false },
      { task_id: "T3", status: "working", tracker_status: "done", has_contract: true },
      { task_id: "T4", status: "approved", tracker_status: null, has_contract: true },
    ],
  })
  assert.equal(result.status, "attention")
  assert.deepEqual(result.unprepared_tasks.items, ["T2"])
  assert.deepEqual(result.sync, { in_sync: 1, lagging: 1, diverged: 1, unmapped: 1 })
  assert.deepEqual(result.diverged_tasks.items, ["T3"])
  assert.deepEqual(result.pending_items.items, [{ id: "w-1", kind: "decision", age_minutes: 90 }])
  assert.deepEqual(result.failed_tracker_writes.items, [{ task_id: "T1", action: "move_status" }])
  assert.match(result.next_action, /T1/)
  assert.ok(!JSON.stringify(result).includes("SECRET"))
})

test("work layer is ok when nothing is open", () => {
  const result = layerHealth("work", { statusMap, now: NOW, taskFolders: [{ task_id: "T1", status: "working", tracker_status: "in progress", has_contract: true }] })
  assert.equal(result.status, "ok")
  assert.match(result.next_action, /^none/)
})

test("task layer reports each field", () => {
  const friction = (key, class_ = "rework", minutes = 60, layer = "task") =>
    ({ event_type: "friction", layer, class: class_, item_id: "x", recurrence_key: key, timestamp: ago(minutes) })
  const events = [
    friction("k1"), friction("k1"), friction("k1", "tool_failure"), friction("old", "rework", 60 * 24 * 30), friction("other", "rework", 5, "work"),
    { event_type: "proposal", event_id: "p1", proposal_id: "prop-1", state: "proposed", layer: "task", expected_effect: SECRET, cheapest_alternative: SECRET, timestamp: ago(1) },
    { event_type: "proposal", event_id: "p2", proposal_id: "prop-2", state: "proposed", layer: "work", timestamp: ago(1) },
  ]
  const chores = [
    { slug: "old-queued", status: "queued", created_at: ago(300), request: SECRET, title: SECRET },
    { slug: "new-queued", status: "queued", created_at: ago(10), request: SECRET },
    { slug: "stuck", status: "blocked", waiting_on: "user", request: SECRET },
    { slug: "to-review", status: "needs_review" },
    { slug: "to-merge", status: "reviewed" },
  ]
  const agents = [{ name: "helper-a", state: "idle" }, { name: "helper-b", state: "unknown" }, { name: "helper-c", state: "active" }]
  const result = layerHealth("task", { chores, events, agents, now: NOW })
  assert.equal(result.status, "attention")
  assert.deepEqual(result.queue, { queued: 2, oldest_age_minutes: 300 })
  assert.deepEqual(result.blocked.items, [{ id: "stuck", waiting_on: "user" }])
  assert.deepEqual(result.helpers_idle_or_unknown.items.map((h) => h.name), ["helper-a", "helper-b"])
  assert.deepEqual(result.waiting_review.items, ["to-review"])
  assert.deepEqual(result.waiting_merge.items, ["to-merge"])
  assert.deepEqual(result.friction.recent_by_class, { rework: 2, tool_failure: 1 })
  assert.deepEqual(result.friction.recurring, [{ recurrence_key: "k1", count: 2 + 1 }])
  assert.equal(result.open_proposals, 1)
  assert.equal(result.next_action, "unblock stuck (waiting on user)")
  assert.ok(!JSON.stringify(result).includes("SECRET"))
})

test("task layer lists arch reviews separately from the chore helper review queue", () => {
  const chores = [
    { slug: "normal-review", status: "needs_review" },
    { slug: "arch-review", status: "needs_review", review_tier: "arch" },
    { slug: "arch-merge", status: "reviewed", review_tier: "arch" },
  ]
  const result = layerHealth("task", { chores, now: NOW })
  assert.deepEqual(result.waiting_review.items, ["normal-review"])
  assert.deepEqual(result.waiting_arch_review.items, ["arch-review"])
  assert.deepEqual(result.waiting_arch_merge.items, ["arch-merge"])
  assert.equal(result.next_action, "wait for arch review arch-review")
  assert.match(formatLayerHealth(result), /waiting_arch_review: 1: arch-review/)
})

test("an arch review never produces a review_waiting nudge for a chore seat", () => {
  const chores = [{ slug: "arch-old", status: "needs_review", review_tier: "arch", agent: "chore-2" }]
  const events = [{ event_type: "chore_status_changed", item_id: "arch-old", status: "needs_review", agent: "chore-2", timestamp: "2026-10-28T11:00:00.000Z" }]
  const agents = [{ name: "chore-1", state: "idle", profile: "opencode" }]
  const result = layerHealth("task", { chores, events, agents, now: NOW })
  assert.equal(result.stalled.items.some((item) => item.kind === "review_waiting"), false)
  assert.deepEqual(result.waiting_arch_review.items, ["arch-old"])
})

test("task layer is ok on an empty world", () => {
  const result = layerHealth("task", { now: NOW })
  assert.equal(result.status, "ok")
  assert.equal(result.queue.oldest_age_minutes, null)
})

test("unknown layer throws", () => {
  assert.throws(() => layerHealth("helper", {}), /work or task/)
})

test("unsafe ids and request text never leak", () => {
  const chores = [{ slug: SECRET, status: "blocked", waiting_on: SECRET, request: SECRET }]
  const result = layerHealth("task", { chores, now: NOW })
  assert.ok(!formatLayerHealth(result).includes("SECRET"))
  assert.ok(!JSON.stringify(result).includes("SECRET"))
})

test("output stays under the size limit with a large world", () => {
  const chores = Array.from({ length: 500 }, (_, i) => ({ slug: `chore-${i}`, status: ["blocked", "queued", "needs_review", "reviewed"][i % 4], created_at: ago(i), waiting_on: "task-master" }))
  const agents = Array.from({ length: 200 }, (_, i) => ({ name: `helper-${i}`, state: i % 2 ? "idle" : "unknown" }))
  const task = layerHealth("task", { chores, agents, events: [], now: NOW })
  const taskText = formatLayerHealth(task)
  assert.ok(taskText.length < LAYER_HEALTH_MAX_CHARS)
  assert.ok(JSON.stringify(task).length < LAYER_HEALTH_MAX_CHARS)
  const folders = Array.from({ length: 500 }, (_, i) => ({ task_id: `T${i}`, status: "working", tracker_status: "done", has_contract: false }))
  const work = layerHealth("work", { taskFolders: folders, statusMap, events: [], now: NOW })
  assert.ok(formatLayerHealth(work).length < LAYER_HEALTH_MAX_CHARS)
  assert.ok(JSON.stringify(work).length < LAYER_HEALTH_MAX_CHARS)
  assert.equal(work.unprepared_tasks.count, 500)
  assert.equal(work.unprepared_tasks.items.length, 5)
  assert.throws(() => formatLayerHealth(task, 50), /limit/)
})

test("script refuses the work layer unless the profile is opencode or claude-enterprise", () => {
  for (const profile of ["claude-team", "bogus"]) {
    const env = { ...process.env }
    env.QA_DASHBOARD_MASTER_PROFILE = profile
    const run = spawnSync("node", ["scripts/layer-health.mjs", "work"], { env, encoding: "utf8" })
    assert.equal(run.status, 2, String(profile))
    assert.match(run.stderr, /QA_DASHBOARD_MASTER_PROFILE/)
    assert.equal(run.stdout, "")
  }
})

test("the default OpenCode profile permits the work layer", () => {
  const env = { ...process.env }
  delete env.QA_DASHBOARD_MASTER_PROFILE
  const run = spawnSync("node", ["scripts/layer-health.mjs", "work", "--json"], { env, encoding: "utf8" })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(JSON.parse(run.stdout).layer, "work")
})

test("script allows the work layer for opencode and claude-enterprise", () => {
  for (const profile of ["opencode", "claude-enterprise"]) {
    const run = spawnSync("node", ["scripts/layer-health.mjs", "work", "--json"], {
      env: { ...process.env, QA_DASHBOARD_MASTER_PROFILE: profile }, encoding: "utf8",
    })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(JSON.parse(run.stdout).layer, "work")
  }
})

test("script prints the task layer as JSON", () => {
  const out = execFileSync("node", ["scripts/layer-health.mjs", "task", "--json"], {
    env: { ...process.env, QA_DASHBOARD_MASTER_PROFILE: "claude-team" }, encoding: "utf8",
  })
  assert.equal(JSON.parse(out).layer, "task")
})

const statusEvent = (slug, status, minutes) => ({ event_type: "chore_status_changed", item_id: slug, status, timestamp: ago(minutes) })
const agentEvent = (name, agent_state, minutes) => ({ event_type: "agent_status_changed", agent_name: name, agent_state, timestamp: ago(minutes) })

test("review_waiting fires only after two minutes, for an idle non-claude-team reviewer", () => {
  const chores = [{ slug: "api-host-check", status: "needs_review", agent: "chore-2" }]
  const agents = [{ name: "chore-1", state: "idle", profile: "opencode" }]
  const at = (minutes) => layerHealth("task", { chores, agents, events: [statusEvent("api-host-check", "needs_review", minutes)], now: NOW })
  assert.deepEqual(at(2).stalled.items, [])
  assert.deepEqual(at(3).stalled.items, [{ kind: "review_waiting", id: "api-host-check", age_minutes: 3, agent: "chore-1" }])
  assert.equal(at(6).status, "attention")
  assert.equal(at(6).next_action, "nudge chore-1 (review of api-host-check waiting 6 min)")
  assert.deepEqual(layerHealth("task", { chores, agents, now: NOW }).stalled.items, [], "no status event, no stall")
})

test("review_waiting excludes the submitter, claude-team, and busy reviewers", () => {
  const events = [statusEvent("api-host-check", "needs_review", 10)]
  const chores = [{ slug: "api-host-check", status: "needs_review", agent: "chore-2" }]
  const run = (agents) => layerHealth("task", { chores, agents, events, now: NOW }).stalled
  assert.equal(run([{ name: "chore-2", state: "idle", profile: "opencode" }]).count, 0, "submitter")
  assert.equal(run([{ name: "team-1", state: "idle", profile: "claude-team" }]).count, 0, "claude-team")
  assert.equal(run([{ name: "chore-3", state: "active", profile: "opencode" }]).count, 0, "busy")
  const pick = run([{ name: "chore-2", state: "idle", profile: "opencode" }, { name: "chore-4", state: "idle", profile: "opencode" }])
  assert.deepEqual(pick.items.map((item) => item.agent), ["chore-4"])
})

test("owner_idle fires after two idle minutes, for in_progress, changes_requested and reviewed", () => {
  for (const status of ["in_progress", "changes_requested", "reviewed"]) {
    const chores = [{ slug: "owned", status, agent: "chore-3" }]
    const agents = [{ name: "chore-3", state: "idle", profile: "opencode" }]
    const at = (minutes) => layerHealth("task", { chores, agents, events: [agentEvent("chore-3", "idle", minutes)], now: NOW }).stalled.items
    assert.deepEqual(at(1), [], status)
    assert.deepEqual(at(5), [{ kind: "owner_idle", id: "owned", age_minutes: 5, agent: "chore-3" }], status)
  }
  const chores = [{ slug: "owned", status: "in_progress", agent: "chore-3" }]
  const agents = [{ name: "chore-3", state: "active", profile: "opencode" }]
  assert.equal(layerHealth("task", { chores, agents, events: [agentEvent("chore-3", "idle", 9)], now: NOW }).stalled.count, 0, "active owner")
  assert.equal(layerHealth("task", { chores, agents: [{ name: "chore-3", state: "idle" }], now: NOW }).stalled.count, 0, "no idle event, no stall")
})

test("merge_waiting fires only after five minutes in reviewed", () => {
  const chores = [{ slug: "to-merge", status: "reviewed", agent: "chore-1" }]
  const at = (minutes) => layerHealth("task", { chores, agents: [], events: [statusEvent("to-merge", "reviewed", minutes)], now: NOW }).stalled.items
  assert.deepEqual(at(5), [])
  assert.deepEqual(at(6), [{ kind: "merge_waiting", id: "to-merge", age_minutes: 6, agent: "chore-1" }])
})

test("worktree_no_modules fires for an active chore when main has node_modules and its worktree does not", () => {
  const chores = [{ slug: "wt", status: "in_progress", agent: "chore-3" }]
  const events = [statusEvent("wt", "in_progress", 4)]
  const stalled = (world) => layerHealth("task", { chores, events, agents: [], now: NOW, ...world }).stalled.items
  assert.deepEqual(stalled({ worktrees: [{ slug: "wt", has_node_modules: false }], mainHasNodeModules: true }),
    [{ kind: "worktree_no_modules", id: "wt", age_minutes: 4, agent: "chore-3" }])
  assert.deepEqual(stalled({ worktrees: [{ slug: "wt", has_node_modules: false }], mainHasNodeModules: false }), [])
  assert.deepEqual(stalled({ worktrees: [{ slug: "wt", has_node_modules: true }], mainHasNodeModules: true }), [])
  assert.deepEqual(stalled({ worktrees: [], mainHasNodeModules: true }), [])
  const queued = [{ slug: "wt", status: "queued", agent: null }]
  assert.deepEqual(layerHealth("task", { chores: queued, worktrees: [{ slug: "wt", has_node_modules: false }], mainHasNodeModules: true, now: NOW }).stalled.items, [])
})

test("stalled items come before blocked and other next actions", () => {
  const chores = [
    { slug: "stuck", status: "blocked", waiting_on: "user" },
    { slug: "api-host-check", status: "needs_review", agent: "chore-2" },
  ]
  const agents = [{ name: "chore-1", state: "idle", profile: "opencode" }]
  const result = layerHealth("task", { chores, agents, events: [statusEvent("api-host-check", "needs_review", 6)], now: NOW })
  assert.equal(result.status, "attention")
  assert.equal(result.stalled.count, 1)
  assert.match(result.next_action, /^nudge chore-1 \(review of api-host-check waiting 6 min\)$/)
  assert.match(formatLayerHealth(result), /^stalled: 1: review_waiting api-host-check 6m chore-1/m)
})

test("stalled list caps at six items and stays under the size limit with 200 stalled", () => {
  const chores = Array.from({ length: 200 }, (_, i) => ({ slug: `s-${i}`, status: "needs_review", agent: "chore-2" }))
  const events = chores.map((chore) => statusEvent(chore.slug, "needs_review", 10))
  const agents = [{ name: "chore-1", state: "idle", profile: "opencode" }]
  const result = layerHealth("task", { chores, agents, events, now: NOW })
  assert.equal(result.stalled.count, 200)
  assert.equal(result.stalled.items.length, 6)
  assert.equal(result.stalled.more, 194)
  assert.ok(formatLayerHealth(result).length < LAYER_HEALTH_MAX_CHARS)
  assert.ok(JSON.stringify(result).length < LAYER_HEALTH_MAX_CHARS)
})

test("stalled output carries no request text", () => {
  const chores = [{ slug: "api-host-check", status: "needs_review", agent: "chore-2", request: SECRET, title: SECRET }]
  const agents = [{ name: "chore-1", state: "idle", profile: "opencode" }]
  const result = layerHealth("task", { chores, agents, events: [statusEvent("api-host-check", "needs_review", 5)], now: NOW })
  assert.equal(result.stalled.count, 1)
  assert.ok(!formatLayerHealth(result).includes("SECRET"))
  assert.ok(!JSON.stringify(result).includes("SECRET"))
})
