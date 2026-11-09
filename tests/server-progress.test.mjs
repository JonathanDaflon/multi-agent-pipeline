import assert from "node:assert/strict"
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { createServer as createHttpServer } from "node:http"
import { once } from "node:events"
import { spawn } from "node:child_process"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import WebSocket from "ws"

const SOURCE_ROOT = resolve(new URL("..", import.meta.url).pathname)
const SOURCE_SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url))

async function freePort() {
  const server = createHttpServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const port = server.address().port
  await new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()))
  return port
}

async function waitFor(predicate, description, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10))
  }
  assert.fail(`${description} timed out`)
}

async function startFixtureServer() {
  const root = await mkdtemp(join(tmpdir(), "qa-server-progress-"))
  const home = join(root, "home")
  const chores = join(root, "chores")
  const wip = join(chores, "wip")
  const state = join(home, "state")
  const eventPath = join(chores, "events.jsonl")
  const agentLog = join(root, "herdr-calls.jsonl")
  const herdrPath = join(root, "fake-herdr")
  const apiPort = await freePort()
  const webPortCandidate = await freePort()
  const webPort = webPortCandidate === apiPort ? await freePort() : webPortCandidate

  await mkdir(home, { recursive: true })
  await mkdir(wip, { recursive: true })
  await mkdir(state, { recursive: true })
  await writeFile(eventPath, "")
  await copyFile(SOURCE_SERVER, join(root, "server.mjs"))
  await copyFile(join(SOURCE_ROOT, "server-runtime.mjs"), join(root, "server-runtime.mjs"))
  for (const name of ["src", "config", "scripts", "node_modules"]) {
    await symlink(join(SOURCE_ROOT, name), join(root, name), "dir")
  }
  await writeFile(herdrPath, `#!/usr/bin/env node
const fs = require("node:fs")
const args = process.argv.slice(2)
if (args[0] === "agent" && args[1] === "list") {
  if (process.env.TEST_HERDR_LOG) fs.appendFileSync(process.env.TEST_HERDR_LOG, "list\\n")
  process.stdout.write(JSON.stringify({ result: { agents: [{
    name: "opencode-master", agent: "opencode", pane_id: "pane-1", agent_status: "idle", interactive_ready: true,
  }] } }))
  process.exit(0)
}
process.stderr.write("unexpected fake Herdr command: " + args.join(" "))
process.exit(2)
`)
  await chmod(herdrPath, 0o700)

  const child = spawn(process.execPath, [join(root, "server.mjs")], {
    cwd: root,
    env: {
      ...process.env,
      HOME: home,
      QA_DASHBOARD_API_PORT: String(apiPort),
      QA_DASHBOARD_WEB_PORT: String(webPort),
      QA_DASHBOARD_MASTER_PROFILE: "opencode",
      QA_DASHBOARD_STATE_DIR: state,
      QA_DASHBOARD_TEST_API_ONLY: "1",
      QA_DASHBOARD_DISABLE_WINDOW_MANAGER: "1",
      HERDR_BIN_PATH: herdrPath,
      TEST_HERDR_LOG: agentLog,
      WORKDAY_INVENTORY_SCRIPT: join(root, "missing-inventory.py"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let output = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk) => { output += chunk })
  child.stderr.on("data", (chunk) => { output += chunk })
  const readyText = `qa-dashboard test API: http://127.0.0.1:${apiPort}`
  await new Promise((resolveReady, reject) => {
    const timeout = setTimeout(() => reject(new Error(`server did not start: ${output}`)), 15_000)
    const ready = () => {
      if (!output.includes(readyText)) return
      clearTimeout(timeout)
      resolveReady()
    }
    child.stdout.on("data", ready)
    child.once("error", reject)
    child.once("exit", (code) => reject(new Error(`server exited (${code}): ${output}`)))
    ready()
  })

  return {
    root, apiPort, eventPath, wip, agentLog, child,
    async calls() {
      try { return (await readFile(agentLog, "utf8")).trim().split("\n").filter(Boolean).length }
      catch (error) { if (error.code === "ENOENT") return 0; throw error }
    },
    async close() {
      if (child.exitCode == null && child.signalCode == null) {
        child.kill("SIGTERM")
        await new Promise((resolveExit) => {
          const timeout = setTimeout(() => { child.kill("SIGKILL"); resolveExit() }, 5_000)
          child.once("exit", () => { clearTimeout(timeout); resolveExit() })
        })
      }
      await rm(root, { recursive: true, force: true })
    },
  }
}

function nextProgressMessage(websocket) {
  return new Promise((resolveMessage, reject) => {
    const timeout = setTimeout(() => {
      websocket.off("message", onMessage)
      reject(new Error("timed out waiting for progress push"))
    }, 5_000)
    const onMessage = (buffer) => {
      let message
      try { message = JSON.parse(buffer.toString("utf8")) } catch { return }
      if (message.type !== "changed" || message.scope !== "progress") return
      clearTimeout(timeout)
      websocket.off("message", onMessage)
      resolveMessage(message)
    }
    websocket.on("message", onMessage)
  })
}

test("progress API uses the 5-second agent cache and omits events unless requested", async () => {
  const server = await startFixtureServer()
  try {
    const get = async (path) => {
      const response = await fetch(`http://127.0.0.1:${server.apiPort}${path}`)
      const body = await response.text()
      assert.equal(response.status, 200, body)
      return JSON.parse(body)
    }
    const agents = await get("/api/agents")
    assert.equal(agents.agents.length, 1)
    // Five roles plus the arch-reviewer seat: 1 + 1 + 2 + 3 + 1 + 1.
    assert.equal(agents.seats.length, 10)
    assert.deepEqual(agents.seats[0], {
      seat: "work-manager", role: "work-manager",
      occupant: { agent_name: "opencode-master", pane_id: "pane-1", profile: null, model: null },
      alive: true, state: "idle",
    })
    assert.equal(await server.calls(), 1)

    const progress = await get("/api/progress")
    assert.equal(Object.hasOwn(progress, "events"), false)
    assert.equal(progress.chore_states.groups.needs_review, "review")
    assert.equal(progress.chore_states.labels.changes_requested, "changes requested")
    assert.equal(progress.chore_states.colors.in_progress, "#89b4fa")
    assert.equal(progress.chore_states.tone_colors.progress, "#89b4fa")
    assert.equal(await server.calls(), 1, "/api/progress should use the cached agent list")

    const withEvents = await get("/api/progress?events=1")
    assert.deepEqual(withEvents.events, [])
    assert.equal(await server.calls(), 1)

    await get("/api/agents?refresh=1")
    assert.equal(await server.calls(), 2, "explicit refresh should bypass the cache")
  } finally {
    await server.close()
  }
})

test("server pushes progress changes for event appends and chore.yaml edits", async () => {
  const server = await startFixtureServer()
  const websocket = new WebSocket(`ws://127.0.0.1:${server.apiPort}/ws`)
  try {
    await new Promise((resolveOpen, reject) => {
      websocket.once("open", resolveOpen)
      websocket.once("error", reject)
    })

    const eventPush = nextProgressMessage(websocket)
    await (await import("node:fs/promises")).appendFile(server.eventPath,
      `${JSON.stringify({ event_id: "push-event", event_type: "progress", item_type: "chore", item_id: "example", source_agent: "chore-3", summary: "updated" })}\n`)
    assert.deepEqual(await eventPush, { type: "changed", scope: "progress" })

    const choreDir = join(server.wip, "push-chore")
    const newFolderPush = nextProgressMessage(websocket)
    await mkdir(choreDir)
    await writeFile(join(choreDir, "chore.yaml"), "kind: chore\nstatus: queued\nrequest: Push test\n")
    assert.deepEqual(await newFolderPush, { type: "changed", scope: "progress" })

    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100))
    const editPush = nextProgressMessage(websocket)
    await writeFile(join(choreDir, "chore.yaml"), "kind: chore\nstatus: in_progress\nrequest: Push test\n")
    assert.deepEqual(await editPush, { type: "changed", scope: "progress" })
  } finally {
    websocket.close()
    await server.close()
  }
})
