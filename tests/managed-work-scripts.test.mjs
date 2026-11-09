import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { appendManagedEvent } from "../src/core/event-types.mjs"
import { readProgressEvents } from "../src/progress-board.mjs"
import { pendingItems } from "../src/core/managed-work.mjs"

const repoRoot = new URL("..", import.meta.url).pathname

async function withTempRoot(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-managed-work-test-"))
  try { await run(root, join(root, "chores", "events.jsonl")) }
  finally { await rm(root, { recursive: true, force: true }) }
}

function run(root, script, args) {
  const env = { ...process.env, QA_DASHBOARD_ROOT: root, HOME: root, TMPDIR: root, QA_DASHBOARD_STATE_DIR: root }
  delete env.PROGRESS_EVENT_LOG
  const result = spawnSync(join(repoRoot, "scripts", script), args, {
    cwd: repoRoot, env, encoding: "utf8",
  })
  return { status: result.status, json: JSON.parse(result.stdout.trim()) }
}

const lines = async (path) => (await readFile(path, "utf8").catch(() => "")).split("\n").filter(Boolean)
const proposeArgs = (key, layer = "work") => [
  "--layer", layer, "--recurrence-key", key, "--evidence", "e1", "--evidence", "e2",
  "--cheapest-alternative", "change a rule", "--expected-effect", "fewer pings",
]

test("log-friction appends exactly one event", async () => {
  await withTempRoot(async (root, path) => {
    const out = run(root, "log-friction.mjs", [
      "--class", "rework", "--layer", "task", "--item", "t1", "--recurrence-key", "k1", "--interruptions", "2", "--minutes", "10",
    ])
    assert.equal(out.status, 0)
    const stored = await lines(path)
    assert.equal(stored.length, 1)
    assert.deepEqual(JSON.parse(stored[0]).cost, { interruptions: 2, minutes: 10 })
    const bad = run(root, "log-friction.mjs", ["--class", "bogus", "--layer", "task", "--item", "t1", "--recurrence-key", "k1"])
    assert.equal(bad.status, 1)
    assert.equal(bad.json.ok, false)
    assert.equal((await lines(path)).length, 1)
  })
})

test("propose appends a proposed event, refuses duplicates, the cap, and missing evidence", async () => {
  await withTempRoot(async (root, path) => {
    const first = run(root, "propose.mjs", proposeArgs("k1"))
    assert.equal(first.status, 0)
    const event = JSON.parse((await lines(path))[0])
    assert.equal(event.state, "proposed")
    assert.equal(event.priority, null)

    const dup = run(root, "propose.mjs", proposeArgs("k1"))
    assert.deepEqual([dup.status, dup.json.reason], [1, "duplicate"])
    assert.equal(run(root, "propose.mjs", proposeArgs("k2")).status, 0)
    assert.equal(run(root, "propose.mjs", proposeArgs("k3")).status, 0)
    const capped = run(root, "propose.mjs", proposeArgs("k4"))
    assert.deepEqual([capped.status, capped.json.reason], [1, "cap"])
    assert.equal((await lines(path)).length, 3)

    const noEvidence = run(root, "propose.mjs", ["--layer", "task", "--recurrence-key", "z", "--cheapest-alternative", "x", "--expected-effect", "y"])
    assert.equal(noEvidence.status, 1)
    const noAlt = run(root, "propose.mjs", ["--layer", "task", "--recurrence-key", "z", "--evidence", "e1", "--expected-effect", "y"])
    assert.equal(noAlt.status, 1)
    assert.equal((await lines(path)).length, 3)
  })
})

test("record-decision appends once, is idempotent, and rejects stale versions", async () => {
  await withTempRoot(async (root, path) => {
    await appendManagedEvent({
      event_type: "needs_human", work_id: "w1", reason: "pick", proposed_answer: "fold in", kind: "decision", source_agent: "work-master",
    }, { eventPath: path })
    const version = pendingItems(await readProgressEvents(path))[0].version

    const stale = run(root, "record-decision.mjs", ["--work", "w1", "--status", "approved", "--version", "old", "--decision-id", "d1"])
    assert.deepEqual([stale.status, stale.json.reason, stale.json.current_version], [1, "stale", version])
    assert.equal((await lines(path)).length, 1)

    const args = ["--work", "w1", "--status", "approved", "--body", "ok", "--version", version, "--decision-id", "d1"]
    assert.equal(run(root, "record-decision.mjs", args).status, 0)
    assert.equal((await lines(path)).length, 2)
    const again = run(root, "record-decision.mjs", args)
    assert.deepEqual([again.status, again.json.duplicate], [0, true])
    assert.equal((await lines(path)).length, 2)
    assert.equal(pendingItems(await readProgressEvents(path)).length, 0)
  })
})
