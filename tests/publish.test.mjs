import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const publishScript = fileURLToPath(new URL("../scripts/publish.mjs", import.meta.url))
const installerScript = fileURLToPath(new URL("../scripts/install-publish.mjs", import.meta.url))

async function withRepo(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-publish-test-"))
  const stateDir = join(root, "state")
  const herdrCalls = join(root, "herdr-calls.jsonl")
  const prompts = join(root, "herdr-prompts.jsonl")
  const eventPath = join(root, "chores", "events.jsonl")
  const herdr = join(root, "herdr-fake")
  await mkdir(join(root, "chores", "wip"), { recursive: true })
  await writeFile(herdr, `#!/usr/bin/env node
const fs = require("node:fs")
const args = process.argv.slice(2)
fs.appendFileSync(process.env.PUBLISH_HERDR_CALLS, JSON.stringify(args) + "\\n")
if (args[0] === "agent" && args[1] === "get") {
  process.stdout.write(JSON.stringify({ result: { agent: {
    name: "helper-a", pane_id: args[2], task_label: "chore-task-completed-not-done",
  } } })); process.exit(0)
}
if (args[0] === "agent" && args[1] === "list") {
  process.stdout.write(JSON.stringify({ result: { agents: [
    { name: "claude-master", pane_id: "w1:p4", agent: "claude", agent_status: "idle" },
  ] } })); process.exit(0)
}
if (args[0] === "agent" && args[1] === "prompt") {
  fs.appendFileSync(process.env.PUBLISH_HERDR_PROMPTS, JSON.stringify({ target: args[2], message: args.slice(3).join(" ") }) + "\\n"); process.exit(0)
}
process.stderr.write("unexpected Herdr command"); process.exit(2)
`)
  await chmod(herdr, 0o700)
  // Drop the runner's own Herdr variables: inside a Herdr pane they point at the
  // real socket and pane, and the publisher would resolve itself from them.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("HERDR_")))
  const env = {
    ...inherited,
    QA_DASHBOARD_ROOT: root,
    QA_DASHBOARD_STATE_DIR: stateDir,
    QA_DASHBOARD_WAKE_CPU_GUARD: "off", // a loaded machine must not skip the wake under test

    PROGRESS_EVENT_LOG: eventPath,
    HERDR_BIN_PATH: herdr,
    PUBLISH_HERDR_CALLS: herdrCalls,
    PUBLISH_HERDR_PROMPTS: prompts,
  }
  try { await run({ root, stateDir, eventPath, herdrCalls, prompts, herdr, env }) }
  finally { await rm(root, { recursive: true, force: true }) }
}

function publish(root, env, args, { input } = {}) {
  return execFileSync(process.execPath, [publishScript, ...args], {
    cwd: root,
    env,
    encoding: "utf8",
    ...(input == null ? {} : { input }),
  })
}

async function linesAt(path) {
  try {
    const text = await readFile(path, "utf8")
    return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  } catch (error) {
    if (error.code === "ENOENT") return []
    throw error
  }
}

test("publishes a task stage with Herdr identity and appendProgressEvent fields", async () => {
  await withRepo(async ({ root, eventPath, herdrCalls, prompts, env }) => {
    const output = publish(root, { ...env, HERDR_PANE_ID: "w2:p6" }, [
      "task", "86bcnr3er", "folder_review", "Folder ready for master review",
      "--files", "src/main.js", "tests/main.test.mjs", "--checks", "npm test: pass",
    ])
    const result = JSON.parse(output)
    const [event] = await linesAt(eventPath)
    assert.equal(result.event_id, event.event_id)
    assert.deepEqual({
      event_type: event.event_type,
      item_type: event.item_type,
      item_id: event.item_id,
      work_type: event.work_type,
      work_id: event.work_id,
      source_agent: event.source_agent,
      agent_name: event.agent_name,
      pane_id: event.pane_id,
      status: event.status,
      title: event.title,
      changed_files: event.changed_files,
      checks: event.checks,
      source: event.source,
    }, {
      event_type: "progress",
      item_type: "task",
      item_id: "86bcnr3er",
      work_type: "task",
      work_id: "86bcnr3er",
      source_agent: "helper-a",
      agent_name: "helper-a",
      pane_id: "w2:p6",
      status: "folder_review",
      title: "chore-task-completed-not-done",
      changed_files: ["src/main.js", "tests/main.test.mjs"],
      checks: ["npm test: pass"],
      source: "publish",
    })
    assert.deepEqual((await linesAt(herdrCalls)).map((args) => args.slice(0, 2)), [["agent", "get"]])
    assert.deepEqual(await linesAt(prompts), [])
  })
})

test("blocked updates and asks wake the master by default", async () => {
  await withRepo(async ({ root, eventPath, prompts, env }) => {
    await mkdir(join(root, "chores", "wip", "blocked-chore"), { recursive: true })
    await writeFile(join(root, "chores", "wip", "blocked-chore", "chore.yaml"), `kind: chore
status: blocked
blocked:
  waiting_on: task-master
request: Synthetic test blocker
`)
    const blocked = JSON.parse(publish(root, { ...env, PUBLISH_AGENT: "helper-b" }, [
      "chore", "blocked-chore", "blocked", "Need an answer", "--waiting-on", "task-master",
    ]))
    const ask = JSON.parse(publish(root, { ...env, HERDR_PANE_ID: "w2:p6" }, [
      "ask", "ask-1", "open", "Please confirm the plan", "--title", "Plan question",
    ]))

    assert.equal(blocked.notified, true)
    assert.equal(ask.notified, true)
    const events = await linesAt(eventPath)
    assert.deepEqual(events.filter((event) => ["progress", "ask"].includes(event.event_type))
      .map((event) => [event.event_type, event.status, event.waiting_on]), [
      ["progress", "blocked", "task-master"],
      ["ask", "open", null],
    ])
    assert.equal(events[0].summary, "BLOCKED: Need an answer")
    assert.equal(events.find((event) => event.event_type === "ask").assigned_agent, "task-master")
    const ping = await linesAt(prompts)
    assert.deepEqual(ping.map((prompt) => prompt.target), ["claude-master"])
    assert.equal(ping[0].message, "[wake] 1 blocked, 0 asks. Run node scripts/master-boot.mjs")
  })
})

test("queuing a task needs its contract and wakes right away", async () => {
  await withRepo(async ({ root, eventPath, herdrCalls, env }) => {
    assert.throws(() => publish(root, { ...env, PUBLISH_AGENT: "opencode-master" }, [
      "task", "86bcqueue1", "queued", "contract approved",
    ]), /queued needs an approved contract at tasks\/86bcqueue1\/contract.md/)
    assert.deepEqual(await linesAt(eventPath), [])

    await mkdir(join(root, "tasks", "86bcqueue1"), { recursive: true })
    await writeFile(join(root, "tasks", "86bcqueue1", "contract.md"), "# contract\n")
    const result = JSON.parse(publish(root, { ...env, PUBLISH_AGENT: "opencode-master" }, [
      "task", "86bcqueue1", "queued", "contract approved",
    ]))
    const [event] = await linesAt(eventPath)
    assert.equal(result.notified, true)
    assert.deepEqual([event.event_type, event.item_type, event.item_id, event.status, event.source_agent],
      ["progress", "task", "86bcqueue1", "queued", "opencode-master"])
    assert.ok((await linesAt(herdrCalls)).length > 0, "publish runs helper-wake --once for a queued task")
  })
})

test("no-notify records an opt-out and does not call helper-wake", async () => {
  await withRepo(async ({ root, eventPath, herdrCalls, env }) => {
    const result = JSON.parse(publish(root, { ...env, PUBLISH_AGENT: "helper-c" }, [
      "chore", "quiet-chore", "blocked", "Wait for review", "--waiting-on", "user", "--no-notify",
    ]))
    const [event] = await linesAt(eventPath)
    assert.equal(result.notified, false)
    assert.equal(event.source, "publish-no-notify")
    assert.deepEqual(await linesAt(herdrCalls), [])
  })
})

test("normal progress and work_completed do not wake the master", async () => {
  await withRepo(async ({ root, eventPath, herdrCalls, env }) => {
    const progress = JSON.parse(publish(root, { ...env, PUBLISH_AGENT: "helper-d" }, [
      "chore", "normal-chore", "in_progress", "Tests started",
    ]))
    const completion = JSON.parse(publish(root, { ...env, PUBLISH_AGENT: "helper-d" }, [
      "chore", "normal-chore", "review", "Checks passed", "--done",
    ]))
    assert.equal(progress.notified, false)
    assert.equal(completion.notified, false)
    assert.deepEqual((await linesAt(eventPath)).map((event) => event.event_type), ["progress", "work_completed"])
    assert.deepEqual(await linesAt(herdrCalls), [])
  })
})

test("invalid input writes nothing and tasks cannot use --done", async () => {
  await withRepo(async ({ root, eventPath, env }) => {
    const cases = [
      [["chore", "bad", "blocked", "Missing owner"], /requires --waiting-on/],
      [["task", "id", "done", "Task done", "--done"], /tasks do not use --done/],
      [["task", "id", "unknown", "Bad stage"], /task status must be a task stage/],
      [["chore", "bad", "in_progress", "Bad file", "--files", "/private/file"], /repo-relative/],
    ]
    for (const [args, expected] of cases) assert.throws(() => publish(root, env, args), expected)
    await assert.rejects(readFile(eventPath), { code: "ENOENT" })
  })
})

test("summary can be read from stdin", async () => {
  await withRepo(async ({ root, eventPath, env }) => {
    publish(root, { ...env, PUBLISH_AGENT: "helper-stdin" }, ["task", "task-id", "working", "-"], {
      input: "Working on the requested fix.\n",
    })
    assert.equal((await linesAt(eventPath))[0].summary, "Working on the requested fix.")
  })
})

test("installer previews local-only targets and never touches Claude Team", async () => {
  await withRepo(async ({ root }) => {
    const home = join(root, "home")
    const env = { ...process.env, HOME: home }
    const preview = JSON.parse(execFileSync(process.execPath, [installerScript], { cwd: root, env, encoding: "utf8" }))
    assert.equal(preview.mode, "preview")
    assert.equal(preview.network_access, false)
    assert.equal(preview.claude_team_touched, false)
    assert.equal(preview.copies.length, 2)
    await assert.rejects(readFile(join(home, ".claude", "skills", "publish", "SKILL.md")), { code: "ENOENT" })

    const installed = JSON.parse(execFileSync(process.execPath, [installerScript, "--apply"], { cwd: root, env, encoding: "utf8" }))
    assert.equal(installed.mode, "installed")
    assert.match(await readFile(join(home, ".claude", "skills", "publish", "SKILL.md"), "utf8"), /\/publish/)
    assert.match(await readFile(join(home, ".config", "opencode", "command", "publish.md"), "utf8"), /scripts\/publish\.mjs/)
    await assert.rejects(readFile(join(home, ".claude-team", "skills", "publish", "SKILL.md")), { code: "ENOENT" })
  })
})
