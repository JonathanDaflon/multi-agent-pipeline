import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { writeFakeHerdrBinary } from "../src/herdr/fake-herdr.mjs"
import { DEFAULT_SEATS } from "../src/core/seats.mjs"
import { runWatcherCycle } from "../src/watcher/cycle.mjs"
import { HELPER_WAKE_COOLDOWN_MS } from "../src/watcher/constants.mjs"
import { cpuGuard } from "../src/watcher/steps/usage.mjs"
import { planMerge } from "../src/watcher/steps/merge.mjs"
import { planAgentStatusEvents } from "../src/watcher/steps/agent-sync.mjs"
import { planBlockedNotifications, planMasterPing, queueMasterEvents } from "../src/watcher/steps/wake-master.mjs"
import { planHelperWakes } from "../src/watcher/steps/wake-helpers.mjs"

const NOW = 1_700_000_000_000

test("the CPU guard skips above the threshold unless bypassed, and logs the load", () => {
  const busy = cpuGuard({ load: [7], cores: 4 })
  assert.equal(busy.skip, true)
  assert.deepEqual(busy.logEntry, { event: "cpu_guard_skip", load_1m: 7, cpu_count: 4, load_ratio: 1.75 })
  assert.equal(cpuGuard({ load: [7], cores: 4, bypass: true }).skip, false)
  assert.equal(cpuGuard({ load: [1], cores: 4 }).skip, false)
})

test("the single queue handles reviewed chores in either worktree mode and done branch cleanup", () => {
  const branch = { slug: "a", status: "reviewed", worktree_mode: "branch", branch: "chore/a", worktree: "/w/a" }
  const baseline = { slug: "b", status: "reviewed", worktree_mode: "baseline", branch: null, worktree: "/w/b" }
  const doneBranch = { slug: "c", status: "done", worktree_mode: "branch", branch: "chore/c", worktree: "/w/c" }
  const doneBaseline = { slug: "d", status: "done", worktree_mode: "baseline", branch: null, worktree: "/w/d" }
  const chores = [branch, baseline, doneBranch, doneBaseline]
  assert.deepEqual(planMerge({ chores, lockFree: true }).queue.map((chore) => chore.slug), ["a", "b", "c"])
  assert.equal(planMerge({ chores: [branch], lockFree: true }).run, true)
  assert.equal(planMerge({ chores: [branch], lockFree: false }).run, false)
  assert.equal(planMerge({ chores: [doneBaseline], lockFree: true }).run, false)
})

test("agent status events are planned from the events already read, once per state change", () => {
  const agents = [{ name: "chore-1", pane_id: "w1:p1", agent_status: "working" }, { name: "chore-2", pane_id: "w1:p2", agent_status: "idle" }]
  const events = [{ event_type: "agent_status_changed", pane_id: "w1:p2", agent_state: "idle", herdr_status: "idle" }]
  const planned = planAgentStatusEvents({ agents, events, now: new Date(NOW) })
  assert.deepEqual(planned.map((event) => event.pane_id), ["w1:p1"])
  assert.equal(planned[0].summary, "chore-1 state unknown -> active")
  assert.equal(planAgentStatusEvents({ agents, events: [...events, ...planned], now: new Date(NOW) }).length, 0)
})

test("a blocked chore gets one notification, and a resolved one drops its key", () => {
  const chores = [{ slug: "stuck", status: "blocked", waiting_on: "task-master", created_at: "2026-10-27T00:00:00Z" }]
  const state = { notifications: {} }
  const first = planBlockedNotifications({ chores, events: [], state, now: NOW })
  assert.equal(first.length, 1)
  assert.equal(first[0].summary, "Chore stuck is blocked waiting on task-master")
  assert.equal(Object.keys(state.notifications).length, 1)
  assert.equal(planBlockedNotifications({ chores, events: [], state, now: NOW + 1 }).length, 0)
  planBlockedNotifications({ chores: [], events: [], state, now: NOW + 2 })
  assert.deepEqual(state.notifications, {})
})

test("a blocked helper event and an ask queue for the master, once", () => {
  const state = {}
  const chores = [{ slug: "stuck", status: "blocked", waiting_on: "task-master" }]
  const events = [
    { event_id: "e1", event_type: "chore_status_changed", item_type: "chore", item_id: "stuck", work_id: "stuck", status: "blocked", source_agent: "chore-2", timestamp: "t1" },
    { event_id: "e2", event_type: "ask", item_type: "ask", item_id: "ask-9", assigned_agent: "task-master", timestamp: "t2" },
  ]
  queueMasterEvents(events, state, chores, { seed: true })
  assert.deepEqual(state.masterQueue, {})
  queueMasterEvents([...events, { event_id: "e3", event_type: "ask", item_type: "ask", item_id: "ask-10", assigned_agent: "task-master" }], state, chores)
  assert.deepEqual(Object.values(state.masterQueue).map((item) => item.kind), ["ask"])
})

test("the master ping waits for an idle master, honours the cooldown, and names the waiting counts", () => {
  const queue = { e1: { event_id: "e1", kind: "ask", item_id: "ask-9" } }
  const agents = [{ name: "claude-master", pane_id: "w2:p1", agent_status: "idle" }]
  const env = {}
  const plan = planMasterPing({ state: { masterQueue: { ...queue } }, chores: [], agents, env, now: NOW })
  assert.equal(plan.ping.message, "[wake] 0 blocked, 1 ask. Run node scripts/master-boot.mjs")
  const busy = planMasterPing({ state: { masterQueue: { ...queue } }, chores: [], agents: [{ ...agents[0], agent_status: "working" }], env, now: NOW })
  assert.equal(busy.ping, null)
  const cooling = planMasterPing({ state: { masterQueue: { ...queue }, lastMasterPingAt: NOW - 1 }, chores: [], agents, env, now: NOW })
  assert.equal(cooling.ping, null)
  const later = planMasterPing({ state: { masterQueue: { ...queue }, lastMasterPingAt: NOW - HELPER_WAKE_COOLDOWN_MS }, chores: [], agents, env, now: NOW })
  assert.notEqual(later.ping, null)
})

test("helper wakes skip protected and busy panes, and a second agent on the same action waits", () => {
  const agents = [
    { name: "chore-1", pane_id: "w1:p1", agent: "opencode", agent_status: "idle", interactive_ready: true },
    { name: "chore-2", pane_id: "w1:p2", agent: "opencode", agent_status: "idle", interactive_ready: true },
    { name: "chore-3", pane_id: "w9:p9", agent: "opencode", agent_status: "idle", interactive_ready: true },
    { name: "chore-4", pane_id: "w1:p4", agent: "opencode", agent_status: "working", interactive_ready: true },
  ]
  const roster = []
  const state = { prompts: {}, actions: {} }
  const plan = planHelperWakes({
    agents, roster, masters: new Set(), excluded: new Set(), chores: [], events: [],
    nextAction: ({ agentName }) => ({ action: "start", slug: "same-chore", agentName }),
    routerState: null, state, now: NOW, root: "/synthetic/repo", maxParallel: 3, protectedPaneId: "w9:p9",
  })
  assert.deepEqual(plan.prompts.map((prompt) => prompt.identity), ["chore-1"])
  assert.equal(plan.skipped, 3)
  assert.equal(plan.prompts[0].message, "Run node /synthetic/repo/scripts/helper-next.mjs chore-1 and follow its action.")
  assert.equal(state.actions["same-chore:start"], NOW)
})

test("one watcher cycle prompts an idle helper once and writes its state", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-watcher-cycle-"))
  try {
    for (const dir of ["chores/wip/queued-chore", "scripts", "config"]) await mkdir(join(root, dir), { recursive: true })
    await writeFile(join(root, "chores/wip/queued-chore/chore.yaml"), "kind: chore\nstatus: queued\nrequest: Synthetic\n")
    await writeFile(join(root, "config/seats.json"), JSON.stringify(DEFAULT_SEATS))
    await writeFile(join(root, "config/profiles.json"), JSON.stringify({ profiles: {} }))
    const agentList = join(root, "agents.json")
    await writeFile(agentList, JSON.stringify({ result: { agents: [
      { name: "chore-1", pane_id: "w1:p1", agent: "opencode", agent_status: "idle", interactive_ready: true },
    ] } }))
    const promptLog = join(root, "prompts.jsonl")
    const herdr = await writeFakeHerdrBinary(join(root, "herdr-fake"))
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("HERDR_")))
    const env = {
      ...inherited, HERDR_ENV: "1", HERDR_BIN_PATH: herdr, TEST_AGENT_LIST: agentList, TEST_PROMPT_LOG: promptLog,
      TEST_HERDR_LOG: join(root, "calls.jsonl"), QA_DASHBOARD_WAKE_CPU_GUARD: "off", QA_DASHBOARD_WAKE_MODE: "poll",
    }
    const stateDir = join(root, "state")
    const cycle = () => runWatcherCycle({
      repoRoot: root, stateDir, herdrBin: herdr, env, now: () => NOW, loadAverage: [0], cpuCount: 4,
      commitRecords: async () => ({ status: "skipped", files: [] }),
      nextAction: () => ({ action: "start", slug: "queued-chore" }),
    })
    const first = await cycle()
    assert.equal(first.prompted, 1)
    assert.equal((await readFile(promptLog, "utf8")).trim().split("\n").length, 1)
    const second = await cycle()
    assert.equal(second.prompted, 0)
    const saved = JSON.parse(await readFile(join(stateDir, "helper-wake-state.json"), "utf8"))
    assert.equal(saved.actions["queued-chore:start"], NOW)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
