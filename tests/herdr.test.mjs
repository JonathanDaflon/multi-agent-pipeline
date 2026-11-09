import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { agentsFrom, createHerdr, HerdrError, paneFrom, parseResult, workspacesFrom } from "../src/herdr/herdr.mjs"
import { createFakeHerdr, writeFakeHerdrBinary } from "../src/herdr/fake-herdr.mjs"

test("parsers accept both Herdr output shapes", () => {
  assert.deepEqual(agentsFrom({ result: { agents: [{ name: "a" }] } }), [{ name: "a" }])
  assert.deepEqual(agentsFrom({ agents: [{ name: "b" }] }), [{ name: "b" }])
  assert.deepEqual(agentsFrom({ result: {} }), [])
  assert.deepEqual(agentsFrom(undefined), [])
  assert.deepEqual(workspacesFrom({ result: { workspaces: [{ workspace_id: "w" }] } }), [{ workspace_id: "w" }])
  assert.deepEqual(paneFrom({ result: { root_pane: { pane_id: "p" }, tab: { tab_id: "t" } } }), { paneId: "p", tabId: "t" })
  assert.deepEqual(paneFrom({ root_pane: { pane_id: "p" } }), { paneId: "p", tabId: null })
  assert.deepEqual(paneFrom({ result: { pane: { pane_id: "split-pane" } } }), { paneId: "split-pane", tabId: null })
  assert.deepEqual(parseResult('{"result":{"ok":true}}'), { ok: true })
  assert.throws(() => parseResult("not json", ["agent", "list"]), (error) => error instanceof HerdrError && /invalid JSON for agent list/.test(error.message))
})

test("client builds the exact CLI arguments and one error shape", async () => {
  const calls = []
  const exec = async (bin, args, options) => {
    calls.push({ bin, args, options })
    if (args[1] === "list") return { stdout: JSON.stringify({ result: { agents: [{ name: "x", pane_id: "p1" }] } }), stderr: "" }
    if (args[1] === "create") return { stdout: JSON.stringify({ result: { root_pane: { pane_id: "np" }, tab: { tab_id: "nt" } } }), stderr: "" }
    if (args[1] === "split") return { stdout: JSON.stringify({ result: { pane: { pane_id: "split-pane" } } }), stderr: "" }
    if (args[1] === "prompt") { const error = new Error("spawn failed"); error.stderr = "no such agent"; error.code = 2; throw error }
    return { stdout: "", stderr: "" }
  }
  const herdr = createHerdr({ bin: "herdr-x", env: { A: "1" }, cwd: "/repo", timeoutMs: 123, exec })

  assert.deepEqual(await herdr.list(), [{ name: "x", pane_id: "p1" }])
  assert.deepEqual(calls[0].args, ["agent", "list"])
  assert.deepEqual([calls[0].bin, calls[0].options.timeout, calls[0].options.cwd, calls[0].options.env], ["herdr-x", 123, "/repo", { A: "1" }])

  assert.deepEqual(await herdr.tabCreate({ workspaceId: "ws", cwd: "/wt", label: "chore-x", environment: { QA_DASHBOARD_ROOT: "/repo" } }), { paneId: "np", tabId: "nt" })
  assert.deepEqual(calls[1].args, ["tab", "create", "--workspace", "ws", "--cwd", "/wt", "--label", "chore-x", "--no-focus", "--env", "QA_DASHBOARD_ROOT=/repo"])

  assert.deepEqual(await herdr.paneSplit({ pane: "parent", direction: "down", cwd: "/repo", environment: { PROFILE: "team" } }), { paneId: "split-pane", tabId: null })
  assert.deepEqual(calls[2].args, ["pane", "split", "parent", "--direction", "down", "--cwd", "/repo", "--no-focus", "--env", "PROFILE=team"])

  await herdr.agentStart({ name: "chore-x", kind: "opencode", pane: "np", args: ["mini", "--model", "m"] }, { timeoutMs: 999 })
  assert.deepEqual(calls[3].args, ["agent", "start", "chore-x", "--kind", "opencode", "--pane", "np", "--", "mini", "--model", "m"])
  assert.equal(calls[3].options.timeout, 999)
  await herdr.agentStart({ name: "master", kind: "claude", pane: "p", args: ["--model", "claude-haiku-5-5"], timeoutMs: 90000 })
  assert.deepEqual(calls[4].args, ["agent", "start", "master", "--kind", "claude", "--pane", "p", "--timeout", "90000", "--", "--model", "claude-haiku-5-5"])

  await herdr.read("p1", { lines: 10 })
  assert.deepEqual(calls[5].args, ["agent", "read", "p1", "--source", "visible", "--lines", "10", "--format", "text"])

  await assert.rejects(herdr.prompt("ghost", "hi"), (error) => error instanceof HerdrError
    && error.message === "no such agent" && error.stderr === "no such agent" && error.code === 2
    && error.args.join(" ") === "agent prompt ghost hi")
  const raw = await herdr.raw(["agent", "prompt", "ghost", "hi"])
  assert.deepEqual([raw.ok, raw.stderr, raw.code, raw.error instanceof Error], [false, "no such agent", 2, true])
  assert.deepEqual(await herdr.raw(["tab", "close", "t"]), { ok: true, stdout: "", stderr: "", error: undefined, code: 0 })
})

test("agent wait uses the bounded status set, no command timeout, and supports abort", async () => {
  const calls = []
  const signal = new AbortController().signal
  const herdr = createHerdr({
    bin: "herdr-x",
    exec: async (_bin, args, options) => {
      calls.push({ args, options })
      return { stdout: JSON.stringify({ result: { status: "done" } }), stderr: "" }
    },
  })

  assert.equal(await herdr.wait("chore-2", { signal }), "done")
  assert.deepEqual(calls[0].args, ["agent", "wait", "chore-2", "--until", "idle", "--until", "done", "--until", "blocked"])
  assert.equal(calls[0].options.timeout, 0)
  assert.equal(calls[0].options.signal, signal)
})

test("the in-process fake and the fake binary behave the same", async () => {
  const fake = createFakeHerdr({ agents: [{ name: "helper", pane_id: "p1", agent_status: "idle" }] })
  assert.deepEqual(await fake.list(), [{ name: "helper", pane_id: "p1", agent_status: "idle" }])
  assert.equal(await fake.wait("helper"), "idle")
  await fake.prompt("helper", "run it")
  assert.deepEqual(fake.prompts, [{ target: "helper", message: "run it" }])
  assert.deepEqual(fake.calls.map((args) => args.slice(0, 2)), [["agent", "list"], ["agent", "wait"], ["agent", "prompt"]])
  assert.deepEqual(await fake.tabCreate({ workspaceId: "ws-1", cwd: "/x", label: "l" }), { paneId: "new-pane", tabId: "new-tab" })
  fake.setListFails(true)
  await assert.rejects(fake.list(), /Herdr unavailable/)
  assert.equal((await fake.raw(["agent", "list"])).ok, false)

  const dir = await mkdtemp(join(tmpdir(), "qa-fake-herdr-"))
  try {
    const bin = await writeFakeHerdrBinary(join(dir, "herdr-fake"))
    const agentList = join(dir, "agents.json")
    const promptLog = join(dir, "prompts.jsonl")
    const callLog = join(dir, "calls.jsonl")
    await import("node:fs/promises").then(({ writeFile }) => writeFile(agentList, JSON.stringify({ result: { agents: [{ name: "helper" }] } })))
    const env = { ...process.env, TEST_AGENT_LIST: agentList, TEST_PROMPT_LOG: promptLog, TEST_HERDR_LOG: callLog }
    const herdr = createHerdr({ bin, env })
    assert.deepEqual(await herdr.list(), [{ name: "helper" }])
    assert.equal(await herdr.wait("helper"), "idle")
    await herdr.prompt("helper", "hello there")
    assert.deepEqual(await herdr.workspaceList(), [{ workspace_id: "ws-1", focused: true }])
    assert.deepEqual(await herdr.tabCreate({ workspaceId: "ws-1", cwd: dir, label: "x" }), { paneId: "new-pane", tabId: "new-tab" })
    assert.equal(await herdr.read("p1"), "fake terminal output")
    assert.deepEqual(JSON.parse((await readFile(promptLog, "utf8")).trim()), { target: "helper", message: "hello there" })
    const calls = (await readFile(callLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    assert.deepEqual(calls.map((args) => args.slice(0, 2)), [["agent", "list"], ["agent", "wait"], ["agent", "prompt"], ["workspace", "list"], ["tab", "create"], ["agent", "read"]])
    await assert.rejects(createHerdr({ bin, env: { ...env, TEST_HERDR_FAIL: "1" } }).list(), /Herdr unavailable/)
    await assert.rejects(herdr.call(["bogus", "command"]), /unexpected fake Herdr command/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("terminalControl streams frames from the fake binary through the adapter", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qa-fake-herdr-stream-"))
  try {
    const bin = await writeFakeHerdrBinary(join(dir, "herdr-fake"))
    const callLog = join(dir, "calls.jsonl")
    const herdr = createHerdr({ bin, env: { ...process.env, TEST_HERDR_LOG: callLog } })
    const child = herdr.terminalControl("w3:p9", { cols: 999, rows: 1 })
    const frames = []
    child.stdout.setEncoding("utf8")
    const closed = new Promise((resolve) => child.on("close", resolve))
    await new Promise((resolve) => child.stdout.on("data", (chunk) => {
      for (const line of chunk.split("\n").filter(Boolean)) frames.push(JSON.parse(line))
      if (frames.length === 1) resolve()
    }))
    assert.equal(frames[0].type, "terminal.frame")
    assert.deepEqual(frames[0].args, ["terminal", "session", "control", "w3:p9", "--takeover", "--cols", "240", "--rows", "8"], "cols and rows are clamped")
    child.stdin.write(JSON.stringify({ type: "terminal.release" }) + "\n")
    assert.equal(await closed, 0)
    assert.equal(frames.at(-1).type, "terminal.closed")
    const calls = (await readFile(callLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    assert.deepEqual(calls[0].slice(0, 3), ["terminal", "session", "control"])
    // The in-process fake records the call but has no stream.
    const fake = createFakeHerdr()
    assert.throws(() => fake.terminalControl("p1"), /no terminal stream/)
    assert.deepEqual(fake.calls[0].slice(0, 4), ["terminal", "session", "control", "p1"])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
