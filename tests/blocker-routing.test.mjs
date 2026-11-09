import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { setChoreStatus } from "../src/chore-status.mjs"
import { parseChoreRecord } from "../src/core/chore-record.mjs"
import { normalizeWaitingOn, WAITING_ON } from "../src/core/waiting-on.mjs"
import { readProgressEvents } from "../src/progress-board.mjs"
import { appendProgressEvent } from "../src/progress-events.mjs"
import { helperWakeRestartStatus } from "../src/helper-wake-restart.mjs"
import { wakeTopic } from "../src/wake-router.mjs"
import { planBlockedNotifications, queueMasterEvents } from "../src/watcher/steps/wake-master.mjs"

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)))

async function withRepo(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-blocker-routing-"))
  try {
    return await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("the waiting-on values are the three blockers, and the retired name is stored as the task master", () => {
  assert.deepEqual([...WAITING_ON], ["task-master", "user", "host"])
  assert.equal(normalizeWaitingOn("orchestrator"), "task-master")
  assert.equal(normalizeWaitingOn("task-master"), "task-master")
  assert.equal(normalizeWaitingOn("user"), "user")
  assert.equal(normalizeWaitingOn("host"), "host")
  assert.equal(normalizeWaitingOn("someone-else"), null)
  assert.equal(normalizeWaitingOn(null), null)
})

test("setChoreStatus blocked stores task-master for the old name and refuses other values", async () => {
  await withRepo(async (root) => {
    await mkdir(join(root, "chores", "wip", "alpha"), { recursive: true })
    await writeFile(join(root, "chores", "wip", "alpha", "chore.yaml"), "kind: chore\nstatus: in_progress\nblocked:\n  waiting_on: null\nrequest: Synthetic\n")
    await setChoreStatus({ repoRoot: root, slug: "alpha", status: "blocked", waitingOn: "orchestrator", agent: "chore-2", reason: "Need an answer" })
    const record = parseChoreRecord(await readFile(join(root, "chores", "wip", "alpha", "chore.yaml"), "utf8"), "alpha")
    assert.equal(record.waiting_on, "task-master")
    await assert.rejects(setChoreStatus({ repoRoot: root, slug: "alpha", status: "blocked", waitingOn: "nobody", agent: "chore-2", reason: "x" }), /waiting_on/)
  })
})

test("publish and progress events accept the old name and the new one, store task-master, and reject other values", async () => {
  await withRepo(async (root) => {
    const eventPath = join(root, "chores", "events.jsonl")
    await mkdir(join(root, "chores"), { recursive: true })
    for (const waitingOn of ["orchestrator", "task-master"]) {
      await appendProgressEvent({
        event_type: "progress", item_type: "chore", item_id: "alpha", work_id: "alpha", work_type: "chore",
        source_agent: "chore-2", status: "blocked", waiting_on: waitingOn, summary: "Need an answer",
      }, { eventPath })
    }
    await assert.rejects(appendProgressEvent({
      event_type: "progress", item_type: "chore", item_id: "alpha", work_id: "alpha", work_type: "chore",
      source_agent: "chore-2", status: "blocked", waiting_on: "nobody", summary: "Need an answer",
    }, { eventPath }), /waiting_on: task-master, user, or host/)
    const stored = (await readProgressEvents(eventPath)).map((event) => event.waiting_on)
    assert.deepEqual(stored, ["task-master", "task-master"])

    const publish = join(repoRoot, "scripts", "publish.mjs")
    const env = { ...process.env, QA_DASHBOARD_ROOT: root, PUBLISH_AGENT: "chore-2" }
    const accepted = execFileSync(process.execPath, [publish, "chore", "alpha", "blocked", "Need an answer", "--waiting-on", "orchestrator"], { env, encoding: "utf8" })
    assert.match(accepted, /"event_type":"progress"/)
    assert.throws(() => execFileSync(process.execPath, [publish, "chore", "alpha", "blocked", "Need an answer", "--waiting-on", "nobody"], { env, encoding: "utf8", stdio: "pipe" }), /task-master, user, or host/)
  })
})

test("the router sends a blocked progress event to the task-master topic for both names, and not for user or host", async () => {
  const subscriptions = JSON.parse(await readFile(join(repoRoot, "config", "subscriptions.json"), "utf8")).subscriptions
  const blocked = (waitingOn) => ({ event_id: "e", event_type: "progress", status: "blocked", waiting_on: waitingOn, item_type: "chore" })
  assert.equal(wakeTopic(blocked("task-master"), subscriptions), "task-master")
  assert.equal(wakeTopic(blocked("orchestrator"), subscriptions), "task-master")
  assert.notEqual(wakeTopic(blocked("user"), subscriptions), "task-master")
  assert.notEqual(wakeTopic(blocked("host"), subscriptions), "task-master")
})

test("a blocked chore notification is written for either name, and an ask to the task master counts", () => {
  const chores = [
    { slug: "old-name", status: "blocked", waiting_on: "orchestrator", created_at: "2026-10-27T00:00:00Z" },
    { slug: "new-name", status: "blocked", waiting_on: "task-master", created_at: "2026-10-27T00:00:00Z" },
  ]
  const state = { notifications: {} }
  const appends = planBlockedNotifications({ chores, events: [], state, now: 1 })
  assert.deepEqual(appends.map((event) => event.item_id).sort(), ["new-name", "old-name"])

  const masterState = { masterSeenEventIds: {} }
  queueMasterEvents([{ event_id: "ask-1", event_type: "ask", item_type: "ask", item_id: "ask-9", assigned_agent: "task-master", timestamp: "t" }], masterState, [], {})
  assert.deepEqual(Object.values(masterState.masterQueue).map((item) => item.kind), ["ask"])
})

test("the restart check reports stale_code false after a restart and true only after the code file moves forward", async () => {
  await withRepo(async (root) => {
    const stateDir = join(root, "state")
    await mkdir(stateDir, { recursive: true })
    const codePath = join(root, "helper-wake.mjs")
    await writeFile(codePath, "// synthetic\n")
    await utimes(codePath, 1_700_000_000.4567, 1_700_000_000.4567)
    const floored = Math.floor((await stat(codePath)).mtimeMs)
    const pid = 4242
    await writeFile(join(stateDir, "helper-wake.pid"), `${pid}\n${floored}\n2026-10-29T18:00:00.000Z\n`)
    const dependencies = {
      repoRoot: root, stateDir, codePath,
      listPids: async () => [pid],
      isAlive: () => true,
      processCommand: async () => `node ${join(root, "scripts", "helper-wake.mjs")} --watch`,
      processCwd: async () => root,
    }
    const fresh = await helperWakeRestartStatus(dependencies)
    assert.deepEqual(fresh.running_pids, [pid])
    assert.equal(fresh.stale_code, false)
    assert.equal(fresh.current_code_version, floored)

    await utimes(codePath, 1_700_000_001.5, 1_700_000_001.5)
    const edited = await helperWakeRestartStatus(dependencies)
    assert.equal(edited.stale_code, true)
  })
})

test("no blocker wording still names the retired role in the files the brief lists", async () => {
  const paths = [
    "config/briefings", ".claude/skills/publish", ".claude/skills/chore/SKILL.md",
    ".claude/skills/chore/agents/worker.md", "docs/git-flow.md",
  ]
  const files = []
  for (const path of paths) {
    const full = join(repoRoot, path)
    const info = await stat(full)
    if (info.isDirectory()) {
      for (const name of await readdirSafe(full)) files.push(join(full, name))
    } else {
      files.push(full)
    }
  }
  for (const file of files) {
    const text = await readFile(file, "utf8")
    assert.doesNotMatch(text, /waiting-on orchestrator/, file)
    assert.doesNotMatch(text, /waiting_on: orchestrator/, file)
  }
})

async function readdirSafe(path) {
  const { readdir } = await import("node:fs/promises")
  return readdir(path)
}
