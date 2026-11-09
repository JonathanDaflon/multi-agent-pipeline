import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { promisify } from "node:util"
import { cancelChoreAction, stopChoreAction, stopChoreWorker } from "../src/chore-control.mjs"

const execFileAsync = promisify(execFile)

async function withRepo(run) {
  const parent = await mkdtemp(join(tmpdir(), "qa-chore-control-"))
  const root = join(parent, "qa-dashboard")
  const slug = "synthetic-worker"
  const worktree = join(parent, "worktrees", slug)
  await mkdir(join(root, "chores", "wip", slug), { recursive: true })
  await mkdir(worktree, { recursive: true })
  await writeFile(join(root, "chores", "wip", slug, "chore.yaml"), `kind: chore
created_at: "2026-10-27T00:00:00Z"
status: in_progress
blocked:
  waiting_on: null
worktree: ${JSON.stringify(worktree)}
request: Synthetic chore control
`)
  const eventsPath = join(root, "chores", "events.jsonl")
  const agentsPath = join(parent, "agents.json")
  const callsPath = join(parent, "herdr-calls.jsonl")
  const herdrBin = join(parent, "herdr-fake")
  await writeFile(eventsPath, `${JSON.stringify({
    event_id: "claim-1",
    event_type: "chore_status_changed",
    item_type: "chore",
    item_id: slug,
    from_status: "queued",
    status: "in_progress",
    agent: "helper-a",
  })}\n`)
  await writeFile(agentsPath, JSON.stringify({ result: { agents: [{
    name: "helper-a",
    pane_id: "w2:p3",
    agent: "opencode",
    agent_status: "working",
    cwd: worktree,
  }] } }))
  await writeFile(herdrBin, `#!/usr/bin/env node
const fs = require("node:fs")
const args = process.argv.slice(2)
fs.appendFileSync(process.env.TEST_HERDR_CALLS, JSON.stringify(args) + "\\n")
if (args[0] === "agent" && args[1] === "list") {
  process.stdout.write(fs.readFileSync(process.env.TEST_AGENTS_JSON, "utf8")); process.exit(0)
}
if (args[0] === "agent" && args[1] === "send-keys") process.exit(0)
process.stderr.write("unexpected command"); process.exit(2)
`)
  await chmod(herdrBin, 0o700)
  try { await run({ parent, root, slug, worktree, agentsPath, callsPath, herdrBin }) }
  finally { await rm(parent, { recursive: true, force: true }) }
}

function fakeHerdrRunner(env) {
  return (bin, args, cwd) => execFileAsync(bin, args, { cwd, env, encoding: "utf8" })
}

test("stop route stops the chore owner when the worker cwd is its worktree", async () => {
  await withRepo(async ({ root, slug, worktree, agentsPath, callsPath, herdrBin }) => {
    const env = { ...process.env, TEST_AGENTS_JSON: agentsPath, TEST_HERDR_CALLS: callsPath }
    const setStatusCalls = []
    const result = await stopChoreAction({
      chore: { slug, status: "in_progress" },
      stopWorker: (choreSlug) => stopChoreWorker({
        slug: choreSlug, repoRoot: root, herdrBin, runHerdr: fakeHerdrRunner(env),
      }),
      setStatus: async (...args) => { setStatusCalls.push(args); return { slug, status: args[1] } },
    })
    assert.deepEqual(setStatusCalls, [[slug, "queued"]])
    assert.deepEqual(result, { slug, status: "queued", agent: "helper-a", archived: false })
    const calls = (await readFile(callsPath, "utf8")).trim().split("\n").map(JSON.parse)
    assert.deepEqual(calls.map((args) => args.slice(0, 2)), [["agent", "list"], ["agent", "send-keys"]])
  })
})

test("cancel route stops a worktree worker before cancelling", async () => {
  await withRepo(async ({ root, slug, worktree, agentsPath, callsPath, herdrBin }) => {
    const env = { ...process.env, TEST_AGENTS_JSON: agentsPath, TEST_HERDR_CALLS: callsPath }
    const setStatusCalls = []
    const result = await cancelChoreAction({
      chore: { slug, status: "in_progress", worktree },
      stopWorker: (choreSlug, options) => stopChoreWorker({
        slug: choreSlug,
        repoRoot: root,
        herdrBin,
        ...options,
        runHerdr: fakeHerdrRunner(env),
      }),
      setStatus: async (...args) => { setStatusCalls.push(args); return { slug, status: args[1] } },
    })
    assert.deepEqual(setStatusCalls, [[slug, "cancelled"]])
    assert.deepEqual(result, { slug, status: "cancelled" })
    const calls = (await readFile(callsPath, "utf8")).trim().split("\n").map(JSON.parse)
    assert.deepEqual(calls.map((args) => args.slice(0, 2)), [["agent", "list"], ["agent", "send-keys"]])
  })
})

test("cancel route proceeds when no chore owner is linked", async () => {
  await withRepo(async ({ root, slug, agentsPath, callsPath, herdrBin }) => {
    await writeFile(join(root, "chores", "events.jsonl"), "")
    const setStatusCalls = []
    const result = await cancelChoreAction({
      chore: { slug, status: "in_progress" },
      stopWorker: (choreSlug, options) => stopChoreWorker({ slug: choreSlug, repoRoot: root, herdrBin, ...options }),
      setStatus: async (...args) => { setStatusCalls.push(args); return { slug, status: args[1] } },
    })
    assert.deepEqual(setStatusCalls, [[slug, "cancelled"]])
    assert.deepEqual(result, { slug, status: "cancelled" })
    await assert.rejects(readFile(callsPath, "utf8"), { code: "ENOENT" })
  })
})
