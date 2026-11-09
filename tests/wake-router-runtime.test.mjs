import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { writeFakeHerdrBinary } from "../src/herdr/fake-herdr.mjs"
import { appendProgressEvent } from "../src/progress-events.mjs"
import { DEFAULT_SEATS } from "../src/core/seats.mjs"
import { runHelperWakeCycle, runHelperWakeWatcher } from "../src/helper-wake.mjs"
import { runWakeRouterCycle, startWakeRouterWatcher } from "../src/wake-router-runtime.mjs"
import { wakePairKey } from "../src/wake-router.mjs"

// Masters come from seats, not the environment; tests still start from a clean
// session so nothing else they read depends on who runs them.
delete process.env.QA_DASHBOARD_MASTER_AGENT_NAME
delete process.env.QA_DASHBOARD_MASTER_PROFILE

const subscriptions = await readFile(new URL("../config/subscriptions.json", import.meta.url), "utf8")

async function withRouter(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-wake-router-"))
  const stateDir = join(root, "state")
  const eventPath = join(root, "chores", "events.jsonl")
  const agentList = join(root, "agents.json")
  const promptLog = join(root, "herdr-prompts.jsonl")
  const herdrCalls = join(root, "herdr-calls.jsonl")
  const herdr = await writeFakeHerdrBinary(join(root, "herdr-fake"))
  try {
    await mkdir(join(root, "chores", "wip"), { recursive: true })
    await mkdir(join(root, "config"), { recursive: true })
    await mkdir(join(root, "scripts"), { recursive: true })
    await writeFile(join(root, "config", "subscriptions.json"), subscriptions)
    await writeFile(join(root, "config", "seats.json"), JSON.stringify(DEFAULT_SEATS))
    await writeFile(join(root, "config", "profiles.json"), JSON.stringify({ profiles: {
      opencode: { masterAgentName: "opencode-master" },
      "claude-team": { masterAgentName: "claude-master" },
    } }))
    await writeFile(eventPath, "")
    await writeFile(agentList, JSON.stringify({ result: { agents: [] } }))
    const env = {
      ...process.env,
      HERDR_ENV: "1",
      QA_DASHBOARD_ROOT: root,
      HERDR_BIN_PATH: herdr,
      TEST_AGENT_LIST: agentList,
      TEST_PROMPT_LOG: promptLog,
      TEST_HERDR_LOG: herdrCalls,
    }
    const context = { root, stateDir, eventPath, agentList, promptLog, herdrCalls, herdr, env }
    context.setAgents = async (agents) => writeFile(agentList, JSON.stringify({ result: { agents } }))
    context.append = async (event, now = 1_800_000_000_000) => appendProgressEvent(event, {
      eventPath,
      now: new Date(now),
    })
    context.cycle = async (time = 1_800_000_000_000) => runWakeRouterCycle({
      repoRoot: root,
      stateDir,
      env,
      herdrBin: herdr,
      now: () => time,
      loadAverage: () => [0],
      cpuCount: 1,
    })
    context.prompts = async () => {
      try { return (await readFile(promptLog, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse) }
      catch (error) { if (error.code === "ENOENT") return []; throw error }
    }
    context.events = async () => {
      try { return (await readFile(eventPath, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse) }
      catch (error) { if (error.code === "ENOENT") return []; throw error }
    }
    await run(context)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function agent(name, overrides = {}) {
  return {
    name, agent: "opencode", pane_id: `w1:${name}`, agent_status: "idle", interactive_ready: true,
    ...overrides,
  }
}

function reviewEvent(agentName = "submitter") {
  return {
    event_type: "chore_status_changed", item_type: "chore", item_id: "review-chore", work_id: "review-chore",
    work_type: "chore", source_agent: agentName, agent: agentName, from_status: "in_progress", status: "needs_review",
    summary: "chore needs review",
  }
}

function assignmentEvent(slug, assignedAgent = "chore-2") {
  return {
    event_type: "work_assigned", item_type: "chore", item_id: slug, work_id: slug, work_type: "chore",
    assigned_agent: assignedAgent, source_agent: "task-master", profile: "opencode", model: "test-model",
    worker_briefing_path: ".claude/skills/chore/agents/worker.md", chore_folder_path: `chores/wip/${slug}`,
    task_contract: "Synthetic assignment", summary: "assigned",
  }
}

test("needs_review prompts all idle eligible reviewers once, excluding submitter and protected agents", async () => {
  await withRouter(async (ctx) => {
    await ctx.setAgents([
      agent("reviewer-a"), agent("reviewer-b", { agent: "claude" }), agent("submitter"),
      agent("team-helper", { agent: "claude", profile: "claude-team" }), agent("fable", { agent: "claude" }),
      agent("opencode-master"), agent("pane-protected", { pane_id: "w9:p9" }),
    ])
    await ctx.cycle() // Seed the cursor at the current end of the append-only log.
    const review = await ctx.append(reviewEvent())
    await ctx.cycle()

    const prompts = await ctx.prompts()
    assert.deepEqual(prompts.map((entry) => entry.target), ["reviewer-a", "reviewer-b", "team-helper"])
    assert.match(prompts[0].message, new RegExp(`^\\[wake\\] event=${review.event_id} topic=chore_status_changed\\n`))
    const deliveries = (await ctx.events()).filter((event) => event.event_type === "delivery_sent")
    assert.deepEqual(deliveries.map((event) => event.agent_name), ["reviewer-a", "reviewer-b", "team-helper"])
    assert.ok(deliveries.every((event) => event.parent_event_id === review.event_id
      && event.title === "chore_status_changed" && event.summary.includes("topic chore_status_changed")))
  })
})

test("busy reviewers stay pending and receive one prompt after an idle status event", async () => {
  await withRouter(async (ctx) => {
    await ctx.setAgents([agent("reviewer", { agent_status: "working" }), agent("submitter")])
    await ctx.cycle()
    const review = await ctx.append(reviewEvent())
    await ctx.cycle()
    assert.equal((await ctx.prompts()).length, 0)
    const statePath = join(ctx.stateDir, "helper-wake-router-state.json")
    const state = JSON.parse(await readFile(statePath, "utf8"))
    assert.equal(Object.values(state.pending).some((pair) => pair.event_id === review.event_id), true)

    await ctx.setAgents([agent("reviewer"), agent("submitter")])
    await ctx.append({
      event_type: "agent_status_changed", item_type: "agent", item_id: "w1:reviewer", agent_name: "reviewer",
      pane_id: "w1:reviewer", source_agent: "reviewer", agent_state: "idle", from_agent_state: "active",
      herdr_status: "idle", summary: "reviewer idle",
    })
    await ctx.cycle()
    assert.deepEqual((await ctx.prompts()).map((entry) => entry.target), ["reviewer"])
  })
})

test("task-master blockers stay pending while busy and use a message prompt when idle", async () => {
  await withRouter(async (ctx) => {
    await ctx.setAgents([agent("fable", { agent: "claude", agent_status: "working" })])
    await ctx.cycle()
    const blocker = await ctx.append({
      event_type: "progress", item_type: "chore", item_id: "blocked-chore", work_id: "blocked-chore",
      source_agent: "chore-2", status: "blocked", waiting_on: "task-master", summary: "Need a decision",
    })
    await ctx.cycle()
    assert.equal((await ctx.prompts()).length, 0)
    let state = JSON.parse(await readFile(join(ctx.stateDir, "helper-wake-router-state.json"), "utf8"))
    assert.equal(Object.values(state.pending).some((pair) => pair.event_id === blocker.event_id), true)

    await ctx.setAgents([agent("fable", { agent: "claude", agent_status: "idle" })])
    await ctx.append({
      event_type: "agent_status_changed", item_type: "agent", item_id: "w1:fable", agent_name: "fable",
      pane_id: "w1:fable", source_agent: "fable", agent_state: "idle", herdr_status: "idle", summary: "idle",
    })
    await ctx.cycle()
    const prompts = await ctx.prompts()
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].target, "fable")
    assert.equal(prompts[0].message, "[task-master] progress blocked-chore by chore-2: Need a decision")
    assert.doesNotMatch(prompts[0].message, /helper-next/)
    state = JSON.parse(await readFile(join(ctx.stateDir, "helper-wake-router-state.json"), "utf8"))
    assert.equal(Object.values(state.delivered).some((pair) => pair.event_id === blocker.event_id), true)
  })
})

test("a queued task still wakes the task-master seat when the watcher runs with that master's identity", async () => {
  await withRouter(async (ctx) => {
    // The 2026-10-29 failure: the task master's boot restarted the watcher, which
    // inherited QA_DASHBOARD_MASTER_AGENT_NAME=fable and filtered fable out.
    ctx.env.QA_DASHBOARD_MASTER_AGENT_NAME = "fable"
    ctx.env.QA_DASHBOARD_MASTER_PROFILE = "claude-team"
    await ctx.setAgents([agent("fable", { agent: "claude" }), agent("opencode-master")])
    await ctx.cycle()
    await ctx.append({
      event_type: "progress", item_type: "task", work_type: "task", item_id: "86bcqueue1", work_id: "86bcqueue1",
      source_agent: "opencode-master", status: "queued", summary: "contract approved",
    })
    await ctx.cycle()
    const prompts = await ctx.prompts()
    assert.deepEqual(prompts.map((entry) => entry.target), ["fable"])
    assert.match(prompts[0].message, /^\[task-master\] TASK QUEUED 86bcqueue1 \(max priority\)/)
  })
})

test("an idle waiter wakes its owner with assigned open work exactly once and restarts", async () => {
  await withRouter(async (ctx) => {
    const slug = "assigned-open-work"
    await mkdir(join(ctx.root, "chores", "wip", slug), { recursive: true })
    await writeFile(join(ctx.root, "chores", "wip", slug, "chore.yaml"), [
      "kind: chore", "scope: qa-dashboard", "status: queued", "request: Synthetic assignment", "",
    ].join("\n"))
    await ctx.setAgents([agent("chore-2")])
    await ctx.append(assignmentEvent(slug, "chore-2"))
    let waitCalls = 0
    let thirdWait
    const thirdWaitReached = new Promise((resolve) => { thirdWait = resolve })
    const watcher = await startWakeRouterWatcher({
      repoRoot: ctx.root,
      stateDir: ctx.stateDir,
      env: ctx.env,
      herdrBin: ctx.herdr,
      loadAverage: () => [0],
      cpuCount: 1,
      watchFactory: () => { const value = new EventEmitter(); value.close = () => {}; return value },
      waitForAgent: async (_name, { signal }) => {
        waitCalls += 1
        if (waitCalls <= 2) {
          return "idle"
        }
        if (waitCalls === 3) thirdWait()
        return new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
        })
      },
      sleep: async () => {},
    })
    await thirdWaitReached
    await watcher.flush()
    assert.equal(waitCalls >= 3, true, "the waiter restarts after each returned idle status")
    assert.equal((await ctx.prompts()).length, 1)
    assert.match((await ctx.prompts())[0].message, /topic=agent_idle/)
    await watcher.close()
  })
})

test("a blocked wait return records no idle wake", async () => {
  await withRouter(async (ctx) => {
    const slug = "blocked-open-work"
    await mkdir(join(ctx.root, "chores", "wip", slug), { recursive: true })
    await writeFile(join(ctx.root, "chores", "wip", slug, "chore.yaml"), [
      "kind: chore", "scope: qa-dashboard", "status: queued", "request: Synthetic assignment", "",
    ].join("\n"))
    await ctx.setAgents([agent("chore-2")])
    await ctx.append(assignmentEvent(slug, "chore-2"))
    let waitReturned
    let waitCalls = 0
    const returned = new Promise((resolve) => { waitReturned = resolve })
    const watcher = await startWakeRouterWatcher({
      repoRoot: ctx.root,
      stateDir: ctx.stateDir,
      env: ctx.env,
      herdrBin: ctx.herdr,
      loadAverage: () => [0],
      cpuCount: 1,
      watchFactory: () => { const value = new EventEmitter(); value.close = () => {}; return value },
      waitForAgent: async (_name, { signal }) => {
        waitCalls += 1
        if (waitCalls === 1) { waitReturned(); return "blocked" }
        return new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
        })
      },
      sleep: async () => {},
    })
    await returned
    const state = JSON.parse(await readFile(join(ctx.stateDir, "helper-wake-router-state.json"), "utf8"))
    assert.deepEqual(state.pending, {})
    assert.deepEqual(state.delivered, {})
    assert.equal((await ctx.prompts()).length, 0)
    await watcher.close()
  })
})

test("the CPU guard prevents starting Herdr waiters", async () => {
  await withRouter(async (ctx) => {
    await ctx.setAgents([agent("chore-2")])
    let waitCalls = 0
    const watcher = await startWakeRouterWatcher({
      repoRoot: ctx.root,
      stateDir: ctx.stateDir,
      env: ctx.env,
      herdrBin: ctx.herdr,
      loadAverage: () => [2],
      cpuCount: 1,
      watchFactory: () => { const value = new EventEmitter(); value.close = () => {}; return value },
      waitForAgent: async () => { waitCalls += 1; return "idle" },
    })
    assert.equal(waitCalls, 0)
    await watcher.close()
  })
})

test("a real reviewer status event wakes the history owner when the chore record has no owner", async () => {
  await withRouter(async (ctx) => {
    await mkdir(join(ctx.root, "chores", "wip", "returned"), { recursive: true })
    await writeFile(join(ctx.root, "chores", "wip", "returned", "chore.yaml"), [
      "kind: chore", "status: changes_requested", "request: Returned work", "",
    ].join("\n"))
    assert.doesNotMatch(await readFile(join(ctx.root, "chores", "wip", "returned", "chore.yaml"), "utf8"), /^owner:/m)
    await ctx.setAgents([agent("chore-1"), agent("chore-2")])
    await ctx.append({
      event_type: "chore_status_changed", item_type: "chore", item_id: "returned", work_id: "returned",
      source_agent: "chore-2", agent: "chore-2", from_status: "queued", status: "in_progress",
      summary: "claimed by owner",
    })
    await ctx.append({
      event_type: "chore_status_changed", item_type: "chore", item_id: "returned", work_id: "returned",
      source_agent: "chore-2", agent: "chore-2", from_status: "in_progress", status: "needs_review",
      summary: "submitted for review",
    })
    await ctx.cycle()
    const returned = await ctx.append({
      event_type: "chore_status_changed", item_type: "chore", item_id: "returned", work_id: "returned",
      source_agent: "chore-1", agent: "chore-1", status: "changes_requested", from_status: "needs_review",
      summary: "changes requested",
    })
    assert.equal(returned.agent, "chore-1")
    assert.equal(returned.source_agent, "chore-1")
    await ctx.cycle()
    assert.deepEqual((await ctx.prompts()).map((entry) => entry.target), ["chore-2"])
    assert.equal((await ctx.events()).some((event) => event.event_type === "delivery_sent"
      && event.parent_event_id === returned.event_id), true)
  })
})

test("dedupe state survives a router restart", async () => {
  await withRouter(async (ctx) => {
    await ctx.setAgents([agent("reviewer"), agent("submitter")])
    await ctx.cycle()
    await ctx.append(reviewEvent())
    await ctx.cycle()
    await ctx.cycle()
    assert.equal((await ctx.prompts()).length, 1)
  })
})

test("bursts merge to one prompt per 30 seconds and leave later pairs pending", async () => {
  await withRouter(async (ctx) => {
    await ctx.setAgents([agent("chore-2")])
    await ctx.cycle()
    const events = []
    for (let index = 0; index < 20; index += 1) {
      events.push(await ctx.append(assignmentEvent(`chore-${index}`)))
    }
    await ctx.cycle()
    let prompts = await ctx.prompts()
    assert.equal(prompts.length, 1)
    assert.equal(events.every((event) => prompts[0].message.includes(event.event_id)), true)

    const later = []
    for (let index = 20; index < 22; index += 1) {
      later.push(await ctx.append(assignmentEvent(`chore-${index}`)))
    }
    await ctx.cycle(1_800_000_000_010)
    assert.equal((await ctx.prompts()).length, 1)
    await ctx.cycle(1_800_000_030_000)
    prompts = await ctx.prompts()
    assert.equal(prompts.length, 2)
    assert.equal(later.every((event) => prompts[1].message.includes(event.event_id)), true)
  })
})

test("a partial final event waits for its newline, while a fresh cursor does not replay old events", async () => {
  await withRouter(async (ctx) => {
    await ctx.setAgents([agent("reviewer"), agent("submitter")])
    const oldEvent = await ctx.append(reviewEvent())
    await ctx.cycle()
    assert.equal((await ctx.prompts()).length, 0)

    const json = JSON.stringify({ event_id: "partial-event", ...assignmentEvent("partial", "reviewer") })
    const split = Math.floor(json.length / 2)
    await appendFile(ctx.eventPath, json.slice(0, split))
    await ctx.cycle()
    assert.equal((await ctx.prompts()).length, 0)
    await appendFile(ctx.eventPath, `${json.slice(split)}\n`)
    await ctx.cycle()
    assert.equal((await ctx.prompts()).length, 1)
    assert.notEqual(oldEvent.event_id, (await ctx.events()).at(-1).event_id)
  })
})

test("idle pending pairs older than two minutes use the missed_wake friction script", async () => {
  await withRouter(async (ctx) => {
    const frictionLog = join(ctx.root, "friction.json")
    ctx.env.TEST_FRICTION_LOG = frictionLog
    await writeFile(join(ctx.root, "scripts", "log-friction.mjs"),
      "import { writeFile } from 'node:fs/promises'; await writeFile(process.env.TEST_FRICTION_LOG, JSON.stringify(process.argv.slice(2)))\n")
    await ctx.setAgents([agent("chore-2")])
    await ctx.cycle()
    await ctx.append(assignmentEvent("first"))
    await ctx.cycle(1_800_000_000_000)
    await ctx.append(assignmentEvent("second"))
    await ctx.cycle(1_800_000_000_001)
    await ctx.cycle(1_800_000_120_002)
    const args = JSON.parse(await readFile(frictionLog, "utf8"))
    assert.deepEqual(args, [
      "--class", "missed_wake", "--layer", "helper", "--item", (await ctx.events()).find((event) => event.item_id === "second").event_id,
      "--recurrence-key", "reviewer-wake-latency", "--agent", "helper-wake",
    ])
  })
})

test("the filesystem watcher routes a new append after its debounce window", async () => {
  await withRouter(async (ctx) => {
    await ctx.setAgents([agent("reviewer"), agent("submitter")])
    const watcher = await startWakeRouterWatcher({
      repoRoot: ctx.root, stateDir: ctx.stateDir, env: ctx.env, herdrBin: ctx.herdr,
      now: () => 1_800_000_000_000, loadAverage: () => [0], cpuCount: 1,
    })
    const review = await ctx.append(reviewEvent())
    await new Promise((resolve) => setTimeout(resolve, 800))
    await watcher.close()
    const prompts = await ctx.prompts()
    assert.equal(prompts.length, 1)
    assert.match(prompts[0].message, new RegExp(`event=${review.event_id}`))
  })
})

test("poll mode retains the 60-second watcher interval and does not start the router", async () => {
  await withRouter(async (ctx) => {
    await runHelperWakeWatcher({
      repoRoot: ctx.root,
      stateDir: ctx.stateDir,
      env: { ...ctx.env, QA_DASHBOARD_WAKE_MODE: "poll" },
      herdrBin: ctx.herdr,
      loadAverage: () => [0],
      cpuCount: 1,
      maxCycles: 1,
    })
    const log = (await readFile(join(ctx.stateDir, "helper-wake.log"), "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(log.find((entry) => entry.event === "watcher_started").interval_ms, 60_000)
    await assert.rejects(readFile(join(ctx.stateDir, "helper-wake-router-state.json"), "utf8"), { code: "ENOENT" })
  })
})

test("router mode keeps the 60-second cycle for merges, blockers, master wakes and status sync", async () => {
  await withRouter(async (ctx) => {
    await runHelperWakeWatcher({
      repoRoot: ctx.root,
      stateDir: ctx.stateDir,
      env: { ...ctx.env, QA_DASHBOARD_WAKE_MODE: "router" },
      herdrBin: ctx.herdr,
      loadAverage: () => [0],
      cpuCount: 1,
      maxCycles: 1,
    })
    const log = (await readFile(join(ctx.stateDir, "helper-wake.log"), "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(log.find((entry) => entry.event === "watcher_started").interval_ms, 60_000)
    await readFile(join(ctx.stateDir, "helper-wake-router-state.json"), "utf8")
  })
})

test("the safety-net poll skips an action already delivered for its event and agent", async () => {
  await withRouter(async (ctx) => {
    await ctx.setAgents([agent("reviewer")])
    const review = await ctx.append(reviewEvent())
    await mkdir(ctx.stateDir, { recursive: true })
    await writeFile(join(ctx.stateDir, "helper-wake-router-state.json"), JSON.stringify({
      cursor: { byte_offset: 0, last_event_id: null },
      pending: {},
      delivered: {
        [wakePairKey(review.event_id, "reviewer")]: {
          event_id: review.event_id, agent: "reviewer", item_id: "review-chore",
        },
      },
      last_prompt_by_agent: {},
      friction_logged: {},
    }))
    await runHelperWakeCycle({
      repoRoot: ctx.root,
      stateDir: ctx.stateDir,
      env: { ...ctx.env, QA_DASHBOARD_WAKE_MODE: "router" },
      herdrBin: ctx.herdr,
      now: () => 1_800_000_000_000,
      loadAverage: () => [0],
      cpuCount: 1,
      nextAction: () => ({ action: "review", slug: "review-chore" }),
    })
    assert.equal((await ctx.prompts()).length, 0)
  })
})

test("a failed wait is logged with its real message", async () => {
  await withRouter(async (ctx) => {
    const slug = "logged-failure-work"
    await mkdir(join(ctx.root, "chores", "wip", slug), { recursive: true })
    await writeFile(join(ctx.root, "chores", "wip", slug, "chore.yaml"), [
      "kind: chore", "scope: qa-dashboard", "status: queued", "request: Synthetic assignment", "",
    ].join("\n"))
    await ctx.setAgents([agent("chore-2")])
    await ctx.append(assignmentEvent(slug, "chore-2"))
    let failedReached
    const failed = new Promise((resolve) => { failedReached = resolve })
    const watcher = await startWakeRouterWatcher({
      repoRoot: ctx.root,
      stateDir: ctx.stateDir,
      env: ctx.env,
      herdrBin: ctx.herdr,
      loadAverage: () => [0],
      cpuCount: 1,
      watchFactory: () => { const value = new EventEmitter(); value.close = () => {}; return value },
      waitForAgent: async (_name, { signal }) => {
        if (_name === "chore-2") {
          failedReached()
          throw new Error("herdr wait refused:\n  pane gone")
        }
        return new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
        })
      },
      sleep: async () => {},
    })
    await failed
    let log = ""
    for (let attempt = 0; attempt < 100 && !log.includes("router_wait_failed"); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      log = await readFile(join(ctx.stateDir, "helper-wake.log"), "utf8").catch(() => "")
    }
    const entry = log.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((line) => line.event === "router_wait_failed")
    assert.equal(entry?.error, "herdr wait refused: pane gone")
    await watcher.close()
  })
})

test("one failed wait does not stop another agent's idle wake", async () => {
  await withRouter(async (ctx) => {
    for (const [slug, name] of [["failing-wait-work", "chore-2"], ["healthy-wait-work", "chore-3"]]) {
      await mkdir(join(ctx.root, "chores", "wip", slug), { recursive: true })
      await writeFile(join(ctx.root, "chores", "wip", slug, "chore.yaml"), [
        "kind: chore", "scope: qa-dashboard", "status: queued", "request: Synthetic assignment", "",
      ].join("\n"))
      await ctx.append(assignmentEvent(slug, name))
    }
    await ctx.setAgents([agent("chore-2"), agent("chore-3")])
    let healthyCalls = 0
    const watcher = await startWakeRouterWatcher({
      repoRoot: ctx.root,
      stateDir: ctx.stateDir,
      env: ctx.env,
      herdrBin: ctx.herdr,
      loadAverage: () => [0],
      cpuCount: 1,
      watchFactory: () => { const value = new EventEmitter(); value.close = () => {}; return value },
      waitForAgent: async (name, { signal }) => {
        if (name === "chore-2") throw new Error("herdr wait refused: pane gone")
        healthyCalls += 1
        if (healthyCalls === 1) return "idle"
        return new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
        })
      },
      sleep: async () => {},
    })
    let prompts = []
    for (let attempt = 0; attempt < 200 && !prompts.some((prompt) => JSON.stringify(prompt).includes("chore-3")); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      prompts = await ctx.prompts()
    }
    assert.equal(prompts.some((prompt) => JSON.stringify(prompt).includes("chore-3")), true, "the healthy agent still gets its idle wake")
    assert.equal(prompts.some((prompt) => JSON.stringify(prompt).includes("chore-2")), false, "the failing agent is not woken by its own failure")
    const log = await readFile(join(ctx.stateDir, "helper-wake.log"), "utf8")
    assert.match(log, /"event":"router_wait_failed".*"error":"herdr wait refused: pane gone"/)
    await watcher.close()
  })
})
