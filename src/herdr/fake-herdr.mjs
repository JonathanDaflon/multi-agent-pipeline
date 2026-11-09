// The one Herdr fake for tests.
//
// `createFakeHerdr` is an in-process client with the same methods as
// `createHerdr`, backed by a mutable agent list and a call log. For tests
// that spawn a script, `writeFakeHerdrBinary` writes a small node program
// that behaves the same way and reads its state from environment variables:
//
//   TEST_AGENT_LIST          file with { result: { agents: [...] } } for `agent list`
//   TEST_PROMPT_LOG          every `agent prompt` appended as { target, message } JSON
//   TEST_HERDR_LOG           every call appended as a JSON array of its arguments
//   TEST_HERDR_FAIL=1        `agent list` fails with exit 2
//   TEST_AGENTS_AFTER_CLOSE  copied over TEST_AGENT_LIST after `tab close`
//   TEST_AGENTS_AFTER_START  copied over TEST_AGENT_LIST after `agent start`

import { chmod, writeFile } from "node:fs/promises"
import { agentsFrom, HerdrError, paneFrom, workspacesFrom } from "./herdr.mjs"

export const FAKE_WORKSPACES = Object.freeze([{ workspace_id: "ws-1", focused: true }])
export const FAKE_NEW_PANE = Object.freeze({ root_pane: { pane_id: "new-pane" }, tab: { tab_id: "new-tab" } })

export function createFakeHerdr({
  agents = [],
  workspaces = [...FAKE_WORKSPACES],
  newPane = FAKE_NEW_PANE,
  listFails = false,
  readOutput = "fake terminal output",
  waitStatuses = ["idle"],
} = {}) {
  const state = { agents: [...agents], listFails }
  const calls = []
  const prompts = []
  const waits = [...waitStatuses]
  const record = (args) => { calls.push(args) }
  const fail = (args, message) => { throw new HerdrError(message, { args, stderr: message, code: 2 }) }

  return {
    bin: "fake-herdr",
    calls,
    prompts,
    get agents() { return state.agents },
    setAgents(next) { state.agents = [...next] },
    setListFails(value) { state.listFails = Boolean(value) },
    async raw(args) {
      try {
        const stdout = await this.call(args)
        return { ok: true, stdout, stderr: "", error: undefined, code: 0 }
      } catch (error) {
        return { ok: false, stdout: "", stderr: error.stderr || error.message, error, code: 2 }
      }
    },
    async call(args) {
      record(args)
      const [group, command, target, text] = args
      if (group === "agent" && command === "list") {
        if (state.listFails) fail(args, "Herdr unavailable")
        return JSON.stringify({ result: { agents: state.agents } })
      }
      if (group === "agent" && command === "prompt") {
        prompts.push({ target, message: text })
        return ""
      }
      if (group === "agent" && command === "send-keys") return ""
      if (group === "agent" && command === "read") return readOutput
      if (group === "agent" && command === "start") return JSON.stringify({ result: { ok: true } })
      if (group === "workspace" && command === "list") return JSON.stringify({ result: { workspaces } })
      if (group === "workspace" && command === "create") return JSON.stringify({ result: newPane })
      if (group === "tab" && command === "create") return JSON.stringify({ result: newPane })
      if (group === "pane" && command === "split") return JSON.stringify({ result: { pane: { pane_id: newPane.root_pane?.pane_id || newPane.pane?.pane_id } } })
      if (group === "tab" && command === "close") return ""
      if (group === "pane" && command === "close") return ""
      if (group === "pane" && command === "get") return JSON.stringify({ result: { pane_id: target } })
      fail(args, `unexpected fake Herdr command: ${args.join(" ")}`)
    },
    async json(args) { return JSON.parse(await this.call(args)).result },
    list() { return this.json(["agent", "list"]).then((result) => agentsFrom({ result })) },
    async wait(name) {
      const args = ["agent", "wait", name, "--until", "idle", "--until", "done", "--until", "blocked"]
      record(args)
      return waits.shift() || "idle"
    },
    prompt(name, text) { return this.call(["agent", "prompt", name, text]) },
    sendKeys(name, keys) { return this.call(["agent", "send-keys", name, keys]) },
    read(paneId, { lines = 40, source = "visible", format = "text" } = {}) {
      return this.call(["agent", "read", paneId, "--source", source, "--lines", String(lines), "--format", format])
    },
    agentStart({ name, kind, pane, args = [], timeoutMs }) {
      const cli = ["agent", "start", name, "--kind", kind, "--pane", pane]
      if (timeoutMs) cli.push("--timeout", String(timeoutMs))
      if (args.length) cli.push("--", ...args)
      return this.call(cli)
    },
    paneSplit({ pane, current = false, direction = "right", cwd, environment = {}, focus = false }) {
      const cli = ["pane", "split", ...(pane ? [pane] : []), ...(current ? ["--current"] : []), "--direction", direction,
        ...(cwd ? ["--cwd", cwd] : []), ...(focus ? ["--focus"] : ["--no-focus"]),
        ...Object.entries(environment).flatMap(([key, value]) => ["--env", `${key}=${value}`])]
      return this.call(cli)
    },
    workspaceList() { return this.json(["workspace", "list"]).then((result) => workspacesFrom({ result })) },
    workspaceCreate({ cwd, label }) { return this.json(["workspace", "create", "--cwd", cwd, "--label", label]).then((result) => paneFrom({ result })) },
    tabCreate({ workspaceId, cwd, label }) {
      return this.json(["tab", "create", "--workspace", workspaceId, "--cwd", cwd, "--label", label]).then((result) => paneFrom({ result }))
    },
    tabClose(tabId) { return this.call(["tab", "close", tabId]) },
    paneClose(paneId) { return this.call(["pane", "close", paneId]) },
    paneGet(paneId) { return this.json(["pane", "get", paneId]) },
    terminalControl(paneId, { cols = 100, rows = 32 } = {}) {
      record(["terminal", "session", "control", paneId, "--takeover", "--cols", String(cols), "--rows", String(rows)])
      throw new HerdrError("the in-process fake has no terminal stream; use writeFakeHerdrBinary", { args: ["terminal", "session", "control", paneId] })
    },
  }
}

const FAKE_BINARY = `#!/usr/bin/env node
const fs = require("node:fs")
const args = process.argv.slice(2)
const [group, command, target, text] = args
if (process.env.TEST_HERDR_LOG) fs.appendFileSync(process.env.TEST_HERDR_LOG, JSON.stringify(args) + "\\n")
function out(value) { process.stdout.write(typeof value === "string" ? value : JSON.stringify(value)); process.exit(0) }
if (group === "agent" && command === "list") {
  if (process.env.TEST_HERDR_FAIL === "1") { process.stderr.write("Herdr unavailable"); process.exit(2) }
  if (process.env.TEST_AGENT_LIST) out(fs.readFileSync(process.env.TEST_AGENT_LIST, "utf8"))
  out({ result: { agents: [] } })
}
if (group === "agent" && command === "wait") out({ result: { status: process.env.TEST_WAIT_STATUS || "idle" } })
if (group === "agent" && command === "prompt") {
  if (process.env.TEST_PROMPT_LOG) fs.appendFileSync(process.env.TEST_PROMPT_LOG, JSON.stringify({ target, message: text }) + "\\n")
  out("")
}
if (group === "agent" && command === "send-keys") out("")
if (group === "agent" && command === "read") out("fake terminal output")
if (group === "agent" && command === "start") {
  if (process.env.TEST_AGENTS_AFTER_START && process.env.TEST_AGENT_LIST) fs.copyFileSync(process.env.TEST_AGENTS_AFTER_START, process.env.TEST_AGENT_LIST)
  out({ result: { ok: true } })
}
if (group === "workspace" && command === "list") out({ result: { workspaces: ${JSON.stringify(FAKE_WORKSPACES)} } })
if (group === "workspace" && command === "create") out({ result: ${JSON.stringify(FAKE_NEW_PANE)} })
if (group === "tab" && command === "create") out({ result: ${JSON.stringify(FAKE_NEW_PANE)} })
if (group === "pane" && command === "split") out({ result: { pane: { pane_id: ${JSON.stringify(FAKE_NEW_PANE.root_pane.pane_id)} } } })
if (group === "tab" && command === "close") {
  if (process.env.TEST_AGENTS_AFTER_CLOSE && process.env.TEST_AGENT_LIST) fs.copyFileSync(process.env.TEST_AGENTS_AFTER_CLOSE, process.env.TEST_AGENT_LIST)
  out("")
}
if (group === "pane" && command === "close") out("")
if (group === "pane" && command === "get") out({ result: { pane_id: target } })
if (group === "terminal" && command === "session" && target === "control") {
  // One frame, then wait for terminal.release on stdin (or stdin end) and exit.
  process.stdout.write(JSON.stringify({ type: "terminal.frame", pane: args[3], args }) + "\\n")
  let input = ""
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk) => { input += chunk; if (input.includes("terminal.release")) { process.stdout.write(JSON.stringify({ type: "terminal.closed", reason: "released" }) + "\\n"); process.exit(0) } })
  process.stdin.on("end", () => process.exit(0))
} else {
  process.stderr.write("unexpected fake Herdr command: " + args.join(" ")); process.exit(2)
}
`

// Write the fake binary at `path` (made executable) and return the path.
export async function writeFakeHerdrBinary(path) {
  await writeFile(path, FAKE_BINARY, { mode: 0o700 })
  await chmod(path, 0o700)
  return path
}
