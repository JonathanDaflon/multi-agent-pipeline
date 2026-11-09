import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

async function run(script, args, extraEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(), "emit-scripts-"))
  const env = { ...process.env, QA_DASHBOARD_ROOT: dir, ...extraEnv }
  delete env.PROGRESS_EVENT_LOG
  delete env.QA_DASHBOARD_AGENT
  Object.assign(env, extraEnv)
  const result = spawnSync("node", [script, ...args], { env, encoding: "utf8" })
  let events = []
  try { events = (await readFile(join(dir, "chores", "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line)) } catch {}
  await rm(dir, { recursive: true, force: true })
  return { result, out: JSON.parse(result.stdout), events }
}

const drift = ["--task", "T1", "--finding", "shared helper is broken", "--why", "blocks the fix", "--evidence", "src/a.mjs", "--blocks-original-goal", "true", "--kind", "prerequisite"]
const human = ["--work", "w-1", "--kind", "decision", "--reason", "pick an option", "--proposed-answer", "option a"]

test("scope-drift writes one event", async () => {
  const { result, out, events } = await run("scripts/scope-drift.mjs", drift, { QA_DASHBOARD_AGENT: "helper-1" })
  assert.equal(result.status, 0)
  assert.equal(out.ok, true)
  assert.equal(events.length, 1)
  assert.equal(events[0].event_type, "scope_drift")
  assert.equal(events[0].blocks_original_goal, true)
  assert.deepEqual(events[0].evidence, ["src/a.mjs"])
  assert.equal(events[0].source_agent, "helper-1")
})

test("scope-drift --agent wins over the env var", async () => {
  const { events } = await run("scripts/scope-drift.mjs", [...drift, "--agent", "flag-agent"], { QA_DASHBOARD_AGENT: "env-agent" })
  assert.equal(events[0].source_agent, "flag-agent")
})

test("scope-drift rejects bad input", async () => {
  const bad = await run("scripts/scope-drift.mjs", drift.map((v) => (v === "prerequisite" ? "other" : v)))
  assert.equal(bad.result.status, 1)
  assert.equal(bad.out.ok, false)
  assert.equal(bad.events.length, 0)
  const flag = await run("scripts/scope-drift.mjs", drift.map((v) => (v === "true" ? "yes" : v)))
  assert.equal(flag.result.status, 1)
  assert.match(flag.out.reason, /true or false/)
})

test("needs-human writes one event", async () => {
  const { result, out, events } = await run("scripts/needs-human.mjs", human)
  assert.equal(result.status, 0)
  assert.equal(out.ok, true)
  assert.equal(events.length, 1)
  assert.equal(events[0].event_type, "needs_human")
  assert.equal(events[0].work_id, "w-1")
  assert.equal(events[0].source_agent, "agent")
})

test("needs-human rejects bad kind and unknown flags", async () => {
  const bad = await run("scripts/needs-human.mjs", human.map((v) => (v === "decision" ? "chat" : v)))
  assert.equal(bad.result.status, 1)
  assert.equal(bad.out.ok, false)
  assert.equal(bad.events.length, 0)
  const flag = await run("scripts/needs-human.mjs", ["--nope", "x"])
  assert.equal(flag.result.status, 1)
})
