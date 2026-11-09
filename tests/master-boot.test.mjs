import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { appendProgressEvent } from "../src/progress-events.mjs"
import { writeFakeHerdrBinary } from "../src/herdr/fake-herdr.mjs"
import { buildMasterBootSnapshot, formatMasterBootSnapshot, MASTER_BOOT_MAX_CHARS, observabilitySummary } from "../src/master-boot.mjs"

// The boot snapshot switches to the reduced Claude Team view when the session
// profile is claude-team. These tests check the full view, so they must not
// inherit the profile of whichever master session runs them.
delete process.env.QA_DASHBOARD_MASTER_PROFILE

async function withRepo(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-master-boot-"))
  try {
    await mkdir(join(root, "chores", "wip"), { recursive: true })
    await writeFile(join(root, "chores", "events.jsonl"), "")
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function writeChore(root, slug, status, waitingOn = null) {
  const folder = join(root, "chores", "wip", slug)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, "chore.yaml"), `kind: chore
status: ${status}
blocked:
  waiting_on: ${waitingOn || "null"}
request: Synthetic original request that is not the blocker reason.
`)
}

// A synthetic /api/layers answer, shaped like the observability card's input.
const LAYERS = {
  sources: [
    { name: "workday", state: "ok", age_seconds: 12, counts: { prs: 17 } },
    { name: "watcher", state: "ok", age_seconds: 0 },
  ],
  work: { status: "ok", next_action: "none: layer is healthy" },
  task: { status: "attention", next_action: "unblock some-chore" },
  router: { deliveries_last_hour: 8, failures_last_hour: 0 },
  watcher: { alive: true, pending: 3 },
}

test("master boot reports the observability view and what boot did to the watcher", async () => {
  await withRepo(async (root) => {
    const result = await buildMasterBootSnapshot({
      repoRoot: root,
      watcherStatus: { alive: true },
      watcherBoot: { action: "started" },
      layers: LAYERS,
    })
    assert.equal(result.watcher.boot, "started")
    assert.deepEqual(result.observability, {
      available: true,
      sources: [
        { name: "workday", state: "ok", age_seconds: 12 },
        { name: "watcher", state: "ok", age_seconds: 0 },
      ],
      work: { status: "ok", next_action: "none: layer is healthy" },
      task: { status: "attention", next_action: "unblock some-chore" },
      router: { alive: true, pending: 3, deliveries_last_hour: 8, failures_last_hour: 0 },
    })
    assert.deepEqual(observabilitySummary({ error: "dashboard answered 503" }), { available: false, error: "dashboard answered 503" })
  })
})

test("master boot prints bounded chore, blocker, helper, and watcher status", async () => {
  await withRepo(async (root) => {
    await writeChore(root, "blocked-one", "blocked", "task-master")
    await writeChore(root, "review-one", "needs_review")
    await writeChore(root, "merge-one", "reviewed")
    await writeChore(root, "changes-one", "changes_requested")
    await appendProgressEvent({
      event_type: "progress", item_type: "chore", work_type: "chore", item_id: "blocked-one",
      source_agent: "helper-a", status: "blocked", waiting_on: "task-master",
      summary: "Specific blocker reason. More context is private and truncated for the brief.",
    }, { eventPath: join(root, "chores", "events.jsonl") })
    await appendProgressEvent({
      event_type: "chore_status_changed", item_type: "chore", item_id: "review-one",
      status: "needs_review", from_status: "in_progress", agent: "helper-author", source_agent: "helper-author", summary: "submitted",
    }, { eventPath: join(root, "chores", "events.jsonl") })
    await appendProgressEvent({
      event_type: "ask", item_type: "ask", item_id: "ask-42", assigned_agent: "task-master",
      source_agent: "user",
      title: "Private ask text must not appear in boot output", summary: "Private ask text must not appear in boot output",
    }, { eventPath: join(root, "chores", "events.jsonl") })

    const result = await buildMasterBootSnapshot({
      repoRoot: root,
      agents: [
        { name: "claude-master", agent: "claude", agent_status: "idle", pane_id: "w1:p1" },
        { name: "helper-b", agent: "opencode", agent_status: "done", pane_id: "w1:p2" },
        { name: "helper-working", agent: "opencode", agent_status: "working", pane_id: "w1:p3" },
        { name: "protected", agent: "claude", agent_status: "idle", pane_id: "w9:p9" },
      ],
      watcherStatus: { alive: true, lastCycleAt: "2026-10-27T22:00:00Z", lastError: null },
    })
    assert.equal(result.profile, "opencode")
    assert.equal(result.master_agent_name, "work-manager")
    assert.deepEqual(result.chores_by_status, { blocked: 1, changes_requested: 1, needs_review: 1, reviewed: 1 })
    assert.deepEqual(result.blocked, [{
      slug: "blocked-one", waiting_on: "task-master",
      reason: "Specific blocker reason. More context is private and truncated for the brief.",
    }])
    assert.deepEqual(result.needs_review, [{ slug: "review-one", submitted_by: "helper-author" }])
    assert.deepEqual(result.reviewed_waiting_for_merge, ["merge-one"])
    assert.deepEqual(result.open_asks, [{ id: "ask-42" }])
    assert.equal(result.next_action, "answer blocked-one")
    assert.deepEqual(result.changes_requested, ["changes-one"])
    assert.deepEqual(result.idle_helpers, ["helper-b"])
    assert.deepEqual(result.watcher, { alive: true, boot: null, last_cycle_at: "2026-10-27T22:00:00Z", has_error: false })
    assert.deepEqual(result.observability, { available: false, error: "dashboard unreachable" })
    assert.doesNotMatch(JSON.stringify(result), /Synthetic original request|Private ask text/)
    assert.ok(formatMasterBootSnapshot(result).length <= MASTER_BOOT_MAX_CHARS)
  })
})

test("master boot limits blocked reasons to 120 characters", async () => {
  await withRepo(async (root) => {
    await writeChore(root, "blocked-long", "blocked", "host")
    await appendProgressEvent({
      event_type: "progress", item_type: "chore", work_type: "chore", item_id: "blocked-long",
      source_agent: "helper-a", status: "blocked", waiting_on: "host", summary: "x".repeat(200),
    }, { eventPath: join(root, "chores", "events.jsonl") })
    const result = await buildMasterBootSnapshot({ repoRoot: root })
    assert.equal(result.blocked[0].reason.length, 120)
  })
})

test("master boot keeps every blocked chore while bounding a large brief", async () => {
  await withRepo(async (root) => {
    for (let index = 0; index < 40; index += 1) {
      const slug = `blocked-${String(index).padStart(2, "0")}`
      await writeChore(root, slug, "blocked", "task-master")
      await appendProgressEvent({
        event_type: "progress", item_type: "chore", work_type: "chore", item_id: slug,
        source_agent: "helper-a", status: "blocked", waiting_on: "task-master", summary: "x".repeat(120),
      }, { eventPath: join(root, "chores", "events.jsonl") })
    }
    const snapshot = await buildMasterBootSnapshot({ repoRoot: root })
    const output = formatMasterBootSnapshot(snapshot)
    const compact = JSON.parse(output)
    assert.ok(output.length <= MASTER_BOOT_MAX_CHARS)
    assert.equal(compact.blocked.length, 40)
    assert.ok(compact.blocked.every((item) => item.waiting_on === "task-master" && item.reason.length <= 120))
  })
})

test("Claude Team master boot output contains counts and statuses only", async () => {
  await withRepo(async (root) => {
    await writeChore(root, "private-blocker", "blocked", "task-master")
    await appendProgressEvent({
      event_type: "progress", item_type: "chore", work_type: "chore", item_id: "private-blocker",
      source_agent: "helper-a", status: "blocked", waiting_on: "task-master", summary: "Sensitive customer detail",
    }, { eventPath: join(root, "chores", "events.jsonl") })
    const result = await buildMasterBootSnapshot({
      repoRoot: root,
      masterProfile: "claude-team",
      agents: [{ name: "helper-a", agent: "opencode", agent_status: "idle" }],
      watcherStatus: { alive: true, lastError: "sensitive error" },
      watcherBoot: { action: "running" },
      layers: LAYERS,
    })
    const text = JSON.stringify(result)
    assert.doesNotMatch(text, /private-blocker|Sensitive customer detail|helper-a|sensitive error|unblock/)
    assert.deepEqual(result, {
      profile: "claude-team",
      master_agent_name: "claude-master",
      chores_by_status: { blocked: 1 },
      blocked_count: 1,
      needs_review_count: 0,
      reviewed_waiting_for_merge_count: 0,
      changes_requested_count: 0,
      open_asks_count: 0,
      idle_helper_count: 1,
      watcher: { alive: true, boot: "running", has_error: true },
      observability: {
        available: true,
        sources: [{ name: "workday", state: "ok" }, { name: "watcher", state: "ok" }],
        work: { status: "ok" },
        task: { status: "attention" },
        router: { alive: true, pending: 3 },
      },
    })
  })
})

test("master-boot CLI prints the snapshot as compact JSON with a fake Herdr list", async () => {
  await withRepo(async (root) => {
    const agentsPath = join(root, "agents.json")
    const fakeHerdr = await writeFakeHerdrBinary(join(root, "herdr-fake"))
    await writeFile(agentsPath, JSON.stringify({ result: { agents: [
      { name: "helper-idle", agent: "opencode", agent_status: "idle", pane_id: "w1:p1" },
    ] } }))
    const output = execFileSync(process.execPath, [join(new URL("..", import.meta.url).pathname, "scripts", "master-boot.mjs")], {
      cwd: root,
      env: {
        ...process.env,
        QA_DASHBOARD_ROOT: root,
        QA_DASHBOARD_STATE_DIR: join(root, "state"),
        // Never start a real watcher or read the live dashboard from a test.
        QA_DASHBOARD_BOOT_ENSURE: "0",
        QA_DASHBOARD_API_PORT: "1",
        HERDR_BIN_PATH: fakeHerdr,
        TEST_AGENT_LIST: agentsPath,
      },
      encoding: "utf8",
    })
    const result = JSON.parse(output)
    assert.deepEqual(result.idle_helpers, ["helper-idle"])
    assert.equal(result.watcher.boot, "skipped")
    assert.equal(result.observability.available, false)
    assert.ok(output.length <= MASTER_BOOT_MAX_CHARS)
  })
})
