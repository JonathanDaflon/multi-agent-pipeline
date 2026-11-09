import assert from "node:assert/strict"
import { writeFakeHerdrBinary } from "../src/herdr/fake-herdr.mjs"
import { execFileSync } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { readChoreRecords, readProgressBoard, readProgressEvents } from "../src/progress-board.mjs"
import { appendProgressEvent } from "../src/progress-events.mjs"
import { DEFAULT_SEATS } from "../src/core/seats.mjs"
import {
  acquireWatcherLock,
  HELPER_WAKE_COOLDOWN_MS,
  HELPER_WAKE_INTERVAL_MS,
  HELPER_WAKE_MAX_INTERVAL_MS,
  HELPER_WAKE_MIN_INTERVAL_MS,
  cpuLoadRatio,
  helperWakeInterval,
  releaseWatcherLock,
  runHelperWakeCycle,
  runHelperWakeWatcher,
} from "../src/helper-wake.mjs"

const helperWakeScript = fileURLToPath(new URL("../scripts/helper-wake.mjs", import.meta.url))

async function withTempRepo(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-helper-wake-"))
  try {
    await mkdir(join(root, "chores", "wip"), { recursive: true })
    await mkdir(join(root, "scripts"), { recursive: true })
    await mkdir(join(root, "config"), { recursive: true })
    await writeFile(join(root, "config", "seats.json"), JSON.stringify(DEFAULT_SEATS))
    await writeFile(join(root, "config", "profiles.json"), JSON.stringify({ profiles: {
      opencode: { masterAgentName: "opencode-master" },
      "claude-team": { masterAgentName: "claude-master" },
    } }))
    const agentList = join(root, "agents.json")
    const promptLog = join(root, "herdr-prompts.jsonl")
    const herdrCalls = join(root, "herdr-calls.jsonl")
    const herdr = await writeFakeHerdrBinary(join(root, "herdr-fake"))
    await writeFile(agentList, JSON.stringify({ result: { agents: [] } }))
    const stateDir = join(root, "state")
    // Drop the runner's own Herdr variables so a test inside a Herdr pane sees
    // only the fake binary and the state it sets here.
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("HERDR_")))
    const env = {
      ...inherited,
      HERDR_ENV: "1",
      QA_DASHBOARD_WAKE_CPU_GUARD: "off", // a loaded machine must not skip cycles under test
      QA_DASHBOARD_ROOT: root,
      QA_DASHBOARD_MASTER_AGENT_NAME: "team-master",
      HERDR_BIN_PATH: herdr,
      TEST_AGENT_LIST: agentList,
      TEST_PROMPT_LOG: promptLog,
      TEST_HERDR_LOG: herdrCalls,
    }
    await run({ root, stateDir, env, agentList, promptLog, herdrCalls })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function writeChore(root, slug, status, waitingOn = null) {
  await mkdir(join(root, "chores", "wip", slug), { recursive: true })
  await writeFile(join(root, "chores", "wip", slug, "chore.yaml"), `kind: chore
created_at: "2026-10-27T00:00:00Z"
status: ${status}
blocked:
  waiting_on: ${waitingOn || "null"}
request: Synthetic helper-wake test
`)
}

function wakeCycle(options) {
  return runHelperWakeCycle({
    loadAverage: () => [0], cpuCount: 1,
    commitRecords: async () => ({ status: "unchanged", files: [] }),
    ...options,
  })
}

test("watcher runs the single merge queue for reviewed branch and baseline chores", async () => {
  await withTempRepo(async ({ root, stateDir, env }) => {
    let mergeArgs
    let commitCalls = 0
    const result = await wakeCycle({
      repoRoot: root,
      stateDir,
      env,
      commitRecords: async () => { commitCalls += 1; return { status: "committed", files: ["chores/wip/example/chore.yaml"] } },
      readEvents: async () => [],
      readChores: async () => [
        { slug: "ready-branch", status: "reviewed", worktree_mode: "branch", branch: "chore/ready-branch", worktree: join(root, "worktrees", "ready-branch") },
        { slug: "ready-baseline", status: "reviewed", worktree_mode: "baseline", branch: null, worktree: join(root, "worktrees", "ready-baseline") },
      ],
      runMergeQueue: async (args) => {
        mergeArgs = args
        return { merged: 2, results: [{ slug: "ready-branch", status: "done" }, { slug: "ready-baseline", status: "done" }] }
      },
    })
    assert.deepEqual(mergeArgs, { repoRoot: root, agentName: "helper-wake" })
    assert.equal(commitCalls, 1)
    assert.equal(result.merged, 2)
    assert.deepEqual(result.mergeQueueResults.map((item) => item.status), ["done", "done"])
  })
})

test("watcher skips the cycle while the merge lock exists", async () => {
  await withTempRepo(async ({ root, stateDir, env, herdrCalls }) => {
    await writeFile(join(root, "chores", ".merge.lock"), "123\n")
    let eventsRead = false
    let commitCalls = 0
    const result = await wakeCycle({
      repoRoot: root,
      stateDir,
      env,
      commitRecords: async () => { commitCalls += 1; return { status: "committed", files: [] } },
      readEvents: async () => { eventsRead = true; return [] },
      readChores: async () => [],
    })
    assert.equal(result.skipped, "merge lock")
    assert.equal(commitCalls, 0)
    assert.equal(eventsRead, false)
    await assert.rejects(readFile(herdrCalls, "utf8"), { code: "ENOENT" })
  })
})

async function promptCount(path) {
  try { return (await readFile(path, "utf8")).trim().split("\n").filter(Boolean).length }
  catch (error) { if (error.code === "ENOENT") return 0; throw error }
}

test("watcher reads Herdr once and evaluates helper actions in-process with cooldowns", async () => {
  await withTempRepo(async ({ root, stateDir, env, agentList, promptLog, herdrCalls }) => {
    const agents = [
      { name: "helper-a", pane_id: "w1:p1", agent: "opencode", agent_status: "idle", interactive_ready: true },
      { name: "helper-b", pane_id: "w1:p2", agent: "claude", agent_status: "done", interactive_ready: true },
      { name: "opencode-master", pane_id: "w1:p3", agent: "opencode", agent_status: "idle", interactive_ready: true },
      { name: "team-master", pane_id: "w1:p4", agent: "claude", agent_status: "done", interactive_ready: true },
      { name: "protected", pane_id: "w9:p9", agent: "claude", agent_status: "idle", interactive_ready: true },
      { name: "working", pane_id: "w1:p5", agent: "opencode", agent_status: "working", interactive_ready: true },
      { name: "blocked", pane_id: "w1:p6", agent: "claude", agent_status: "blocked", interactive_ready: true },
      { name: "not-ready", pane_id: "w1:p8", agent: "opencode", agent_status: "idle", interactive_ready: false },
    ]
    await writeFile(agentList, JSON.stringify({ result: { agents } }))
    let currentTime = 1_700_000_000_000
    env.TEST_ACTIONS = JSON.stringify({
      "helper-a": { action: "start", slug: "chore-a" },
      "helper-b": { action: "review", slug: "chore-b" },
      "opencode-master": { action: "start", slug: "should-not-run" },
      "team-master": { action: "start", slug: "should-not-run" },
      protected: { action: "start", slug: "should-not-run" },
      working: { action: "start", slug: "should-not-run" },
      blocked: { action: "start", slug: "should-not-run" },
      "not-ready": { action: "start", slug: "should-not-run" },
    })
    const actionCalls = []
    const reads = { events: 0, chores: 0 }
    const readers = {
      readEvents: async (path) => { reads.events += 1; return readProgressEvents(path) },
      readChores: async (path) => { reads.chores += 1; return readChoreRecords(path) },
    }
    const nextAction = ({ agentName }) => {
      actionCalls.push(agentName)
      return JSON.parse(env.TEST_ACTIONS || "{}")[agentName] || { action: "idle" }
    }

    const first = await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => currentTime, nextAction, ...readers })
    assert.equal(first.prompted, 2)
    assert.deepEqual((await readFile(promptLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line).target), ["helper-a", "helper-b"])
    assert.equal((await readFile(herdrCalls, "utf8")).trim().split("\n").filter((call) => JSON.parse(call)[1] === "list").length, 1)
    assert.deepEqual(reads, { events: 1, chores: 1 })

    const second = await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => currentTime + 20_000, nextAction, ...readers })
    assert.equal(second.prompted, 0)
    assert.equal((await readFile(promptLog, "utf8")).trim().split("\n").length, 2)
    assert.equal((await readFile(herdrCalls, "utf8")).trim().split("\n").filter((call) => JSON.parse(call)[1] === "list").length, 2)
    assert.deepEqual(reads, { events: 2, chores: 2 })

    env.TEST_ACTIONS = JSON.stringify({
      "helper-a": { action: "resume", slug: "chore-a" },
      "helper-b": { action: "review", slug: "chore-b" },
    })
    const changedAction = await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => currentTime + 30_000, nextAction, ...readers })
    assert.equal(changedAction.prompted, 1)
    assert.equal(actionCalls.length, 6)
    assert.equal((await readFile(herdrCalls, "utf8")).trim().split("\n").filter((call) => JSON.parse(call)[1] === "list").length, 3)
    assert.deepEqual(reads, { events: 3, chores: 3 })

    currentTime += HELPER_WAKE_COOLDOWN_MS + 30_001
    const cooledDown = await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => currentTime, nextAction, ...readers })
    assert.equal(cooledDown.prompted, 2)
    assert.equal((await readFile(promptLog, "utf8")).trim().split("\n").length, 5)
    assert.equal((await readFile(herdrCalls, "utf8")).trim().split("\n").filter((call) => JSON.parse(call)[1] === "list").length, 4)
    assert.deepEqual(reads, { events: 4, chores: 4 })
  })
})

test("watcher prompts a Claude pane without an interactive_ready flag and skips excluded names", async () => {
  await withTempRepo(async ({ root, stateDir, env, agentList, promptLog }) => {
    const agents = [
      // Started by hand, so Herdr reports no interactive_ready flag.
      { name: "chore-team-1", pane_id: "w1:p1", agent: "claude", agent_status: "idle" },
      { name: "chore-team-2", pane_id: "w1:p2", agent: "claude", agent_status: "working" },
      { name: "opencode-no-flag", pane_id: "w1:p3", agent: "opencode", agent_status: "idle" },
      { name: "fable", pane_id: "w1:p4", agent: "claude", agent_status: "idle", interactive_ready: true },
      { name: "custom-excluded", pane_id: "w1:p5", agent: "opencode", agent_status: "idle", interactive_ready: true },
    ]
    await writeFile(agentList, JSON.stringify({ result: { agents } }))
    env.QA_DASHBOARD_WAKE_EXCLUDE = "custom-excluded"
    const nextAction = ({ agentName }) => ({ action: "start", slug: `chore-${agentName}` })
    const result = await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_700_000_000_000, nextAction })
    assert.equal(result.prompted, 1)
    assert.deepEqual((await readFile(promptLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line).target), ["chore-team-1"])
  })
})

test("wake watcher prompts a recorded Claude Team agent for review and merge", async () => {
  await withTempRepo(async ({ root, stateDir, env, agentList, promptLog }) => {
    await writeChore(root, "review-chore", "needs_review")
    await writeChore(root, "merge-chore", "reviewed")
    await writeFile(agentList, JSON.stringify({ result: { agents: [
      { name: "team-1", pane_id: "w2:p1", agent: "claude", agent_status: "idle", interactive_ready: true },
    ] } }))
    const eventPath = join(root, "chores", "events.jsonl")
    await appendProgressEvent({
      event_type: "agent_profile_recorded", item_type: "agent", item_id: "team-1",
      source_agent: "profile-recorder", agent_name: "team-1", pane_id: "w2:p1", profile: "claude-team",
    }, { eventPath })
    await appendProgressEvent({
      event_type: "chore_status_changed", item_type: "chore", item_id: "review-chore",
      source_agent: "author", agent: "author", status: "needs_review", from_status: "in_progress",
    }, { eventPath })
    await appendProgressEvent({
      event_type: "chore_status_changed", item_type: "chore", item_id: "merge-chore",
      source_agent: "author", agent: "author", status: "needs_review", from_status: "in_progress",
    }, { eventPath })
    await appendProgressEvent({
      event_type: "chore_status_changed", item_type: "chore", item_id: "merge-chore",
      source_agent: "reviewer", agent: "reviewer", status: "reviewed", from_status: "needs_review",
    }, { eventPath })

    for (const action of ["review", "merge"]) {
      const result = await wakeCycle({
        repoRoot: root,
        stateDir,
        herdrBin: env.HERDR_BIN_PATH,
        env,
        nextAction: () => ({ action, slug: `${action}-chore` }),
      })
      assert.equal(result.prompted, 1, `${action} is offered to Claude Team`)
    }
    assert.equal(await promptCount(promptLog), 2)
  })
})

test("watcher records Herdr status changes without using them to change chore status", async () => {
  await withTempRepo(async ({ root, stateDir, env, agentList }) => {
    await writeChore(root, "owned-chore", "in_progress")
    await writeFile(join(root, "chores", "events.jsonl"), `${JSON.stringify({
      event_type: "chore_status_changed",
      item_type: "chore",
      item_id: "owned-chore",
      from_status: "queued",
      status: "in_progress",
      agent: "helper-done",
    })}\n`)
    await writeFile(agentList, JSON.stringify({ result: { agents: [
      { name: "helper-done", pane_id: "w1:p1", agent: "opencode", agent_status: "done", interactive_ready: true },
      { name: "helper-working", pane_id: "w1:p2", agent: "claude", agent_status: "working", interactive_ready: true },
    ] } }))

    const result = await wakeCycle({
      repoRoot: root,
      stateDir,
      herdrBin: env.HERDR_BIN_PATH,
      env,
      now: () => 1_700_000_000_000,
      nextAction: () => ({ action: "idle" }),
    })
    assert.equal(result.agentStatuses, 2)
    assert.equal((await readChoreRecords(join(root, "chores", "wip"))).find((chore) => chore.slug === "owned-chore").status, "in_progress")

    const events = await readProgressEvents(join(root, "chores", "events.jsonl"))
    assert.deepEqual(events.filter((event) => event.event_type === "agent_status_changed")
      .map((event) => [event.agent_name, event.agent_state, event.herdr_status]), [
        ["helper-done", "idle", "done"],
        ["helper-working", "active", "working"],
      ])
    assert.ok(events.filter((event) => event.event_type === "agent_status_changed")
      .every((event) => !Object.hasOwn(event, "status")))

    const unchanged = await wakeCycle({
      repoRoot: root,
      stateDir,
      herdrBin: env.HERDR_BIN_PATH,
      env,
      now: () => 1_700_000_001_000,
      nextAction: () => ({ action: "idle" }),
    })
    assert.equal(unchanged.agentStatuses, 0)
    assert.equal((await readProgressEvents(join(root, "chores", "events.jsonl")))
      .filter((event) => event.event_type === "agent_status_changed").length, 2)
  })
})

test("watcher writes one dashboard notification for blocked task master and user chores", async () => {
  await withTempRepo(async ({ root, stateDir, env, agentList }) => {
    await writeChore(root, "blocked-task-master", "blocked", "task-master")
    await writeChore(root, "blocked-owner", "blocked", "user")
    await writeChore(root, "blocked-host", "blocked", "host")
    await writeFile(agentList, JSON.stringify({ result: { agents: [] } }))

    const first = await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_700_000_000_000 })
    assert.equal(first.notifications, 2)
    const events = await readProgressEvents(join(root, "chores", "events.jsonl"))
    assert.deepEqual(events.filter((event) => event.event_type === "notification").map((event) => event.waiting_on), ["user", "task-master"])

    const board = await readProgressBoard({ repoRoot: root })
    assert.equal(board.notifications.length, 2)
    const second = await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_700_000_020_000 })
    assert.equal(second.notifications, 0)
    assert.equal((await readProgressEvents(join(root, "chores", "events.jsonl"))).filter((event) => event.event_type === "notification").length, 2)

    await writeChore(root, "blocked-task-master", "queued")
    const current = await readProgressBoard({ repoRoot: root })
    assert.equal(current.notifications.length, 1)
    assert.equal(current.notifications[0].waiting_on, "user")
  })
})

test("blocked helper events wake claude-master once and keep the dashboard notification", async () => {
  await withTempRepo(async ({ root, stateDir, env, agentList, promptLog }) => {
    await writeChore(root, "blocked-helper", "blocked", "task-master")
    await writeFile(agentList, JSON.stringify({ result: { agents: [
      { name: "claude-master", pane_id: "w1:p3", agent: "claude", agent_status: "idle" },
    ] } }))
    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_699_999_000_000 })
    const eventPath = join(root, "chores", "events.jsonl")
    await appendProgressEvent({
      event_type: "progress",
      item_type: "chore",
      item_id: "blocked-helper",
      event_id: "blocked-event-1",
      source_agent: "helper-a",
      status: "blocked",
      waiting_on: "task-master",
      summary: "Need help with the merge conflict.",
    }, { eventPath })

    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_700_000_000_000 })
    assert.equal(await promptCount(promptLog), 1)
    const prompt = JSON.parse((await readFile(promptLog, "utf8")).trim())
    assert.equal(prompt.target, "claude-master")
    assert.equal(prompt.message, "[wake] 1 blocked, 0 asks. Run node scripts/master-boot.mjs")
    assert.equal((await readProgressEvents(eventPath)).filter((event) => event.event_type === "notification").length, 1)

    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_700_000_020_000 })
    assert.equal(await promptCount(promptLog), 1)
    assert.equal((await readFile(promptLog, "utf8")).trim().split("\n").length, 1)
  })
})

test("master prompts wait for idle claude-master and stay queued when its pane is protected", async () => {
  await withTempRepo(async ({ root, stateDir, env, agentList, promptLog }) => {
    await writeChore(root, "queued-blocker", "blocked", "task-master")
    await writeFile(agentList, JSON.stringify({ result: { agents: [
      { name: "claude-master", pane_id: "w1:p3", agent: "claude", agent_status: "working" },
    ] } }))
    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_699_999_000_000 })
    await appendProgressEvent({
      event_type: "progress", item_type: "chore", item_id: "queued-blocker",
      event_id: "queued-event", source_agent: "helper-a", status: "blocked",
      waiting_on: "task-master", summary: "Waiting for an answer.",
    }, { eventPath: join(root, "chores", "events.jsonl") })

    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_700_000_000_000 })
    assert.equal(await promptCount(promptLog), 0)
    await assert.rejects(readFile(promptLog, "utf8"), { code: "ENOENT" })

    await writeFile(agentList, JSON.stringify({ result: { agents: [
      { name: "claude-master", pane_id: "w9:p9", agent: "claude", agent_status: "idle" },
    ] } }))
    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_700_000_020_000 })
    assert.equal(await promptCount(promptLog), 0)
    await assert.rejects(readFile(promptLog, "utf8"), { code: "ENOENT" })

    await writeFile(agentList, JSON.stringify({ result: { agents: [
      { name: "claude-master", pane_id: "w1:p3", agent: "claude", agent_status: "done" },
    ] } }))
    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_700_000_040_000 })
    assert.equal(await promptCount(promptLog), 1)
    assert.equal(JSON.parse((await readFile(promptLog, "utf8")).trim()).target, "claude-master")
  })
})

test("only asks addressed to the task master wake claude-master", async () => {
  await withTempRepo(async ({ root, stateDir, env, agentList, promptLog }) => {
    await writeFile(agentList, JSON.stringify({ result: { agents: [
      { name: "claude-master", pane_id: "w1:p3", agent: "claude", agent_status: "idle" },
    ] } }))
    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_699_999_000_000 })
    const eventPath = join(root, "chores", "events.jsonl")
    await appendProgressEvent({
      event_type: "ask", item_type: "ask", item_id: "ask-for-task-master",
      event_id: "ask-event-1", source_agent: "helper-a", assigned_agent: "task-master",
      title: "Please clarify the merge order.",
    }, { eventPath })
    await appendProgressEvent({
      event_type: "ask", item_type: "ask", item_id: "ask-for-user",
      event_id: "ask-event-2", source_agent: "helper-a", assigned_agent: "user",
      title: "This ask is not for the task master.",
    }, { eventPath })

    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_700_000_000_000 })
    assert.equal(await promptCount(promptLog), 1)
    const prompt = JSON.parse((await readFile(promptLog, "utf8")).trim())
    assert.equal(prompt.message, "[wake] 0 blocked, 1 ask. Run node scripts/master-boot.mjs")
  })
})

test("publish-no-notify events are not queued for the master", async () => {
  await withTempRepo(async ({ root, stateDir, env, agentList, promptLog }) => {
    await writeFile(agentList, JSON.stringify({ result: { agents: [
      { name: "claude-master", pane_id: "w1:p3", agent: "claude", agent_status: "idle" },
    ] } }))
    await appendProgressEvent({
      event_type: "progress", item_type: "chore", item_id: "quiet-blocker",
      event_id: "quiet-blocker-event", source_agent: "helper-a", status: "blocked",
      waiting_on: "task-master", source: "publish-no-notify", summary: "Do not notify the master.",
    }, { eventPath: join(root, "chores", "events.jsonl") })

    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_700_000_000_000 })
    await assert.rejects(readFile(promptLog, "utf8"), { code: "ENOENT" })
    const state = JSON.parse(await readFile(join(stateDir, "helper-wake-master-state.json"), "utf8"))
    assert.deepEqual(state.masterQueue, {})
  })
})

test("master wake prompts for the same chore stay ten minutes apart", async () => {
  await withTempRepo(async ({ root, stateDir, env, agentList, promptLog }) => {
    await writeFile(agentList, JSON.stringify({ result: { agents: [
      { name: "claude-master", pane_id: "w1:p3", agent: "claude", agent_status: "idle" },
    ] } }))
    const eventPath = join(root, "chores", "events.jsonl")
    const publishBlocked = (eventId, summary) => appendProgressEvent({
      event_type: "progress", item_type: "chore", item_id: "same-chore",
      work_type: "chore",
      event_id: eventId, source_agent: "helper-a", status: "blocked",
      waiting_on: "task-master", summary,
    }, { eventPath })
    await writeChore(root, "same-chore", "blocked", "task-master")
    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_699_999_000_000 })
    await publishBlocked("same-chore-event-1", "First blocker.")
    const start = 1_700_000_000_000
    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => start })
    assert.equal(await promptCount(promptLog), 1)

    await publishBlocked("same-chore-event-2", "Second blocker.")
    await wakeCycle({
      repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env,
      now: () => start + HELPER_WAKE_COOLDOWN_MS - 1,
    })
    assert.equal(await promptCount(promptLog), 1)
    assert.equal((await readFile(promptLog, "utf8")).trim().split("\n").length, 1)

    await wakeCycle({
      repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env,
      now: () => start + HELPER_WAKE_COOLDOWN_MS + 1,
    })
    assert.equal(await promptCount(promptLog), 2)
    assert.equal((await readFile(promptLog, "utf8")).trim().split("\n").length, 2)
  })
})

test("watcher startup seeds historical event ids and does not replay a blocked chore", async () => {
  await withTempRepo(async ({ root, stateDir, env, agentList, promptLog }) => {
    await writeChore(root, "old-blocker", "blocked", "task-master")
    await writeFile(agentList, JSON.stringify({ result: { agents: [
      { name: "claude-master", pane_id: "w1:p3", agent: "claude", agent_status: "idle" },
    ] } }))
    const eventPath = join(root, "chores", "events.jsonl")
    await appendProgressEvent({
      event_type: "progress", item_type: "chore", item_id: "old-blocker", work_type: "chore",
      event_id: "old-blocked-event", source_agent: "helper-a", status: "blocked",
      waiting_on: "task-master", summary: "Old history must not wake the master.",
    }, { eventPath })

    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_700_000_000_000 })
    assert.equal(await promptCount(promptLog), 0)
    const state = JSON.parse(await readFile(join(stateDir, "helper-wake-master-state.json"), "utf8"))
    assert.equal(state.masterSeenEventIds["old-blocked-event"], true)
  })
})

test("watcher restart seeds existing ids even when an older state file exists", async () => {
  await withTempRepo(async ({ root, stateDir, env, agentList, promptLog }) => {
    await mkdir(stateDir, { recursive: true })
    await writeChore(root, "restart-blocker", "blocked", "task-master")
    await writeFile(agentList, JSON.stringify({ result: { agents: [
      { name: "claude-master", pane_id: "w1:p3", agent: "claude", agent_status: "idle" },
    ] } }))
    const eventPath = join(root, "chores", "events.jsonl")
    await appendProgressEvent({
      event_type: "progress", item_type: "chore", work_type: "chore", item_id: "restart-blocker",
      event_id: "pre-restart-event", source_agent: "helper-a", status: "blocked",
      waiting_on: "task-master", summary: "Do not replay on restart.",
    }, { eventPath })
    await writeFile(join(stateDir, "helper-wake-master-state.json"), JSON.stringify({
      masterQueue: {}, masterSeenEventIds: {},
    }))

    await runHelperWakeWatcher({
      repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env,
      loadAverage: () => [0], cpuCount: 1, maxCycles: 1, now: () => 1_700_000_000_000,
    })
    assert.equal(await promptCount(promptLog), 0)
    const state = JSON.parse(await readFile(join(stateDir, "helper-wake-master-state.json"), "utf8"))
    assert.equal(state.masterSeenEventIds["pre-restart-event"], true)
  })
})

test("a new blocked event is ignored unless its chore.yaml is blocked now", async () => {
  await withTempRepo(async ({ root, stateDir, env, agentList, promptLog }) => {
    await writeChore(root, "still-working", "in_progress")
    await writeFile(agentList, JSON.stringify({ result: { agents: [
      { name: "claude-master", pane_id: "w1:p3", agent: "claude", agent_status: "idle" },
    ] } }))
    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_699_999_000_000 })
    await appendProgressEvent({
      event_type: "progress", item_type: "chore", work_type: "chore", item_id: "still-working",
      event_id: "stale-blocked-event", source_agent: "helper-a", status: "blocked",
      waiting_on: "task-master", summary: "The record is not blocked.",
    }, { eventPath: join(root, "chores", "events.jsonl") })

    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_700_000_000_000 })
    assert.equal(await promptCount(promptLog), 0)
  })
})

test("master wake batches new blockers and asks, keeps pending while working, and gates macOS notification", async () => {
  await withTempRepo(async ({ root, stateDir, env, agentList, promptLog }) => {
    await writeFile(agentList, JSON.stringify({ result: { agents: [
      { name: "claude-master", pane_id: "w1:p3", agent: "claude", agent_status: "working" },
    ] } }))
    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_699_999_000_000 })
    await writeChore(root, "blocker-a", "blocked", "task-master")
    await writeChore(root, "blocker-b", "blocked", "host")
    const eventPath = join(root, "chores", "events.jsonl")
    for (const slug of ["blocker-a", "blocker-b"]) {
      await appendProgressEvent({
        event_type: "progress", item_type: "chore", work_type: "chore", item_id: slug,
        source_agent: "helper-a", status: "blocked", waiting_on: "task-master", summary: `Private ${slug} summary.`,
      }, { eventPath })
    }
    for (const id of ["ask-a", "ask-b"]) {
      await appendProgressEvent({
        event_type: "ask", item_type: "ask", item_id: id, event_id: id,
        source_agent: "helper-a", assigned_agent: "task-master", title: `Private ${id} title.`,
      }, { eventPath })
    }
    const notifications = []
    const notify = async (count) => { notifications.push(count) }

    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_700_000_000_000, notify })
    assert.equal(await promptCount(promptLog), 0, "never ping while the master is working")
    assert.deepEqual(notifications, [], "desktop notifications are off by default")

    env.QA_DASHBOARD_WAKE_NOTIFY = "1"
    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_700_000_010_000, notify })
    assert.deepEqual(notifications, [4])

    await writeFile(agentList, JSON.stringify({ result: { agents: [
      { name: "claude-master", pane_id: "w1:p3", agent: "claude", agent_status: "idle" },
    ] } }))
    await wakeCycle({ repoRoot: root, stateDir, herdrBin: env.HERDR_BIN_PATH, env, now: () => 1_700_000_020_000, notify })
    assert.equal(await promptCount(promptLog), 1)
    const prompt = JSON.parse((await readFile(promptLog, "utf8")).trim())
    assert.equal(prompt.message, "[wake] 2 blocked, 2 asks. Run node scripts/master-boot.mjs")
    assert.doesNotMatch(prompt.message, /blocker-a|blocker-b|ask-a|ask-b|Private/)
  })
})

test("watcher does not prompt two helpers for the same queued action", async () => {
  await withTempRepo(async ({ root, stateDir, env, agentList, promptLog }) => {
    await writeFile(agentList, JSON.stringify({ result: { agents: [
      { name: "helper-a", pane_id: "w1:p1", agent: "opencode", agent_status: "idle", interactive_ready: true },
      { name: "helper-b", pane_id: "w1:p2", agent: "claude", agent_status: "idle", interactive_ready: true },
    ] } }))
    env.TEST_ACTIONS = JSON.stringify({
      "helper-a": { action: "start", slug: "same-chore" },
      "helper-b": { action: "start", slug: "same-chore" },
    })

    const result = await wakeCycle({
      repoRoot: root,
      stateDir,
      herdrBin: env.HERDR_BIN_PATH,
      env,
      now: () => 1_700_000_000_000,
      nextAction: ({ agentName }) => JSON.parse(env.TEST_ACTIONS)[agentName],
    })
    assert.equal(result.prompted, 1)
    assert.equal((await readFile(promptLog, "utf8")).trim().split("\n").length, 1)
  })
})

test("pid lock allows one watcher and recovers a stale pid", async () => {
  await withTempRepo(async ({ root }) => {
    const stateDir = join(root, "state")
    const first = await acquireWatcherLock(stateDir, { pid: 111, isAlive: () => false })
    assert.equal(first.acquired, true)
    const second = await acquireWatcherLock(stateDir, { pid: 222, isAlive: (pid) => pid === 111 })
    assert.equal(second.acquired, false)
    await releaseWatcherLock(first.pidPath, 111)

    const stalePath = join(stateDir, "helper-wake.pid")
    await writeFile(stalePath, "99999999\n")
    const recovered = await acquireWatcherLock(stateDir, { pid: 333, isAlive: () => false })
    assert.equal(recovered.acquired, true)
    await releaseWatcherLock(recovered.pidPath, 333)
  })
})

test("watcher pid file records its code mtime and start time after the pid", async () => {
  await withTempRepo(async ({ root }) => {
    const stateDir = join(root, "state")
    const codePath = join(root, "helper-wake.mjs")
    await writeFile(codePath, "// synthetic watcher source\n")
    const startedAt = "2026-10-27T22:00:00.000Z"
    const lock = await acquireWatcherLock(stateDir, { pid: 123, codePath, startedAt })
    const lines = (await readFile(join(stateDir, "helper-wake.pid"), "utf8")).trim().split("\n")
    assert.equal(lines[0], "123")
    assert.equal(Number(lines[1]) > 0, true)
    assert.equal(lines[2], startedAt)
    await releaseWatcherLock(lock.pidPath, 123)
  })
})

test("CPU guard skips before reading Herdr and writes one skip line", async () => {
  await withTempRepo(async ({ root, stateDir, env, herdrCalls }) => {
    const result = await runHelperWakeCycle({
      repoRoot: root,
      stateDir,
      herdrBin: env.HERDR_BIN_PATH,
      env: { ...env, QA_DASHBOARD_WAKE_CPU_GUARD: "on" }, // this test checks the guard itself
      loadAverage: () => [1.51, 0, 0],
      cpuCount: 1,
      now: () => 1_700_000_000_000,
    })
    assert.equal(result.skipped, "cpu guard")
    await assert.rejects(readFile(herdrCalls, "utf8"), { code: "ENOENT" })
    const logs = (await readFile(join(stateDir, "helper-wake.log"), "utf8")).trim().split("\n").map(JSON.parse)
    assert.deepEqual(logs.map((entry) => entry.event), ["cpu_guard_skip"])
    assert.equal(logs[0].cpu_count, 1)
  })
})

test("watcher interval is clamped and backs off to five minutes, then resets on activity", async () => {
  assert.equal(helperWakeInterval(2_000), HELPER_WAKE_MIN_INTERVAL_MS)
  assert.equal(helperWakeInterval(60_000), HELPER_WAKE_INTERVAL_MS)
  assert.equal(helperWakeInterval(900_000), HELPER_WAKE_MAX_INTERVAL_MS)
  assert.equal(cpuLoadRatio([0.8, 0, 0], 1), 0.8)

  await withTempRepo(async ({ root, stateDir }) => {
    const sleeps = []
    let fakeTime = 1_700_000_000_000
    let cycle = 0
    const result = await runHelperWakeWatcher({
      repoRoot: root,
      stateDir,
      intervalMs: 2_000,
      maxCycles: 5,
      now: () => fakeTime,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds)
        fakeTime += milliseconds
      },
      runCycle: async () => {
        cycle += 1
        return cycle === 3 ? { prompted: 1, notifications: 0 } : { prompted: 0, notifications: 0 }
      },
    })
    assert.equal(result, true)
    assert.deepEqual(sleeps, [10_000, 20_000, 40_000, 10_000])
    const logs = (await readFile(join(stateDir, "helper-wake.log"), "utf8")).trim().split("\n").map(JSON.parse)
    assert.deepEqual(logs.filter((entry) => entry.event === "backoff").map((entry) => entry.next_interval_ms), [20_000, 40_000, 20_000, 40_000])
    assert.equal(logs.filter((entry) => entry.event === "activity").length, 1)
  })
})

test("watcher state records the last cycle time and last error", async () => {
  await withTempRepo(async ({ root, stateDir }) => {
    const cycleTimes = [1_700_000_000_000, 1_700_000_060_000]
    let cycle = 0
    await runHelperWakeWatcher({
      repoRoot: root,
      stateDir,
      now: () => cycleTimes[Math.min(cycle, cycleTimes.length - 1)],
      maxCycles: 2,
      sleep: async () => {},
      runCycle: async () => {
        cycle += 1
        if (cycle === 2) throw new Error("synthetic watcher cycle error")
        return { prompted: 0, notifications: 0 }
      },
    })
    const state = JSON.parse(await readFile(join(stateDir, "helper-wake-state.json"), "utf8"))
    assert.equal(state.last_cycle_at, new Date(cycleTimes[1]).toISOString())
    assert.equal(state.last_error, "synthetic watcher cycle error")
    assert.equal(state.last_error_at, new Date(cycleTimes[1]).toISOString())
  })
})

test("a clean cycle clears the last error but keeps when it happened", async () => {
  await withTempRepo(async ({ root, stateDir }) => {
    const cycleTimes = [1_700_000_000_000, 1_700_000_060_000]
    let cycle = 0
    await runHelperWakeWatcher({
      repoRoot: root,
      stateDir,
      // runCycle increments first, so index the clock by the cycle that just ran.
      now: () => cycleTimes[Math.max(0, Math.min(cycle - 1, cycleTimes.length - 1))],
      maxCycles: 2,
      sleep: async () => {},
      runCycle: async () => {
        cycle += 1
        if (cycle === 1) throw new Error("synthetic watcher cycle error")
        return { prompted: 0, notifications: 0 }
      },
    })
    const state = JSON.parse(await readFile(join(stateDir, "helper-wake-state.json"), "utf8"))
    assert.equal(state.last_cycle_at, new Date(cycleTimes[1]).toISOString())
    assert.equal(state.last_error, null)
    assert.equal(state.last_error_at, new Date(cycleTimes[0]).toISOString())
  })
})

test("watcher starts without HERDR_ENV and logs one clear startup failure when Herdr is unavailable", async () => {
  await withTempRepo(async ({ root, env }) => {
    const plainEnv = { ...env, HOME: root, TEST_HERDR_FAIL: "1" }
    delete plainEnv.HERDR_ENV
    let failure
    try {
      // The script fails within a second; the long timeout only guards a loaded machine.
      execFileSync(process.execPath, [helperWakeScript, "--watch"], {
        env: plainEnv,
        encoding: "utf8",
        timeout: 60_000,
      })
    } catch (error) {
      failure = error
    }
    assert.equal(failure?.status, 1)
    assert.match(failure.stderr, /did not start/)
    assert.doesNotMatch(failure.stderr, /Herdr-managed environment/)
    const log = (await readFile(join(root, ".local", "state", "qa-dashboard", "helper-wake.log"), "utf8"))
      .trim().split("\n").map(JSON.parse)
    assert.equal(log.filter((entry) => entry.event === "watcher_start_failed").length, 1)
  })
})
