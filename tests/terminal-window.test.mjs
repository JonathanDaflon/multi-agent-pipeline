import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { openTerminalWindow, treeOf, windowRecordPath } from "../src/terminal-window.mjs"

async function withState(run) {
  const stateDir = await mkdtemp(join(tmpdir(), "qa-terminal-window-"))
  try {
    await run(stateDir)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
}

// A fake spawner: each call returns the next pid, and every call is recorded.
function fakeSpawner(pids) {
  const calls = []
  const spawner = (terminal, args, options) => {
    calls.push({ terminal, args, options })
    const child = new EventEmitter()
    child.pid = pids[calls.length - 1]
    child.unref = () => {}
    return child
  }
  return { spawner, calls }
}

// A fake process table and ps: `commands` maps pid to its command line, `table` lists parent links.
function fakeSystem({ commands, table = [] }) {
  const signals = []
  return {
    signals,
    command: async (pid) => commands[pid] || "",
    table: async () => table,
    signal: (pid, name) => {
      if (!commands[pid] && !table.some((entry) => entry.pid === pid)) throw new Error("no such process")
      signals.push({ pid, name })
    },
  }
}

const KITTY_SERVER = "/Applications/kitty.app/Contents/MacOS/kitty --start-as=minimized --title qa-dashboard --directory /repo"

test("the first launch spawns one window and records its pid and title", async () => {
  await withState(async (stateDir) => {
    const { spawner, calls } = fakeSpawner([500])
    const window = await openTerminalWindow({
      key: "server", title: "qa-dashboard", terminal: "kitty", args: ["--title", "qa-dashboard"],
      stateDir, spawner, ...fakeSystem({}),
    })
    assert.equal(calls.length, 1)
    assert.equal(window.pid, 500)
    assert.equal(window.reused, false)
    const record = JSON.parse(await readFile(windowRecordPath(stateDir, "server"), "utf8"))
    assert.equal(record.pid, 500)
    assert.equal(record.title, "qa-dashboard")
  })
})

test("replace on restart closes the previous window and every process under it, then spawns", async () => {
  await withState(async (stateDir) => {
    const first = fakeSpawner([500])
    await openTerminalWindow({ key: "server", title: "qa-dashboard", terminal: "kitty", args: [], stateDir, spawner: first.spawner, ...fakeSystem({}) })
    const commands = { 500: KITTY_SERVER }
    const table = [{ pid: 501, ppid: 500 }, { pid: 502, ppid: 501 }, { pid: 503, ppid: 501 }, { pid: 900, ppid: 1 }]
    const system = fakeSystem({ commands, table })
    const second = fakeSpawner([600])
    const window = await openTerminalWindow({
      key: "server", title: "qa-dashboard", terminal: "kitty", args: [], stateDir, replace: true,
      spawner: second.spawner, ...system,
    })
    assert.deepEqual(system.signals.map((signal) => signal.pid).sort(), [500, 501, 502, 503])
    assert.ok(system.signals.every((signal) => signal.name === "SIGTERM"))
    assert.equal(second.calls.length, 1)
    assert.equal(window.pid, 600)
  })
})

test("without replace, a window that is still open is reused and nothing is spawned", async () => {
  await withState(async (stateDir) => {
    const first = fakeSpawner([700])
    await openTerminalWindow({ key: "aws", title: "AWS SSO", terminal: "kitty", args: [], stateDir, spawner: first.spawner, ...fakeSystem({}) })
    const system = fakeSystem({ commands: { 700: "kitty --title AWS SSO" } })
    const again = fakeSpawner([701])
    const window = await openTerminalWindow({ key: "aws", title: "AWS SSO", terminal: "kitty", args: [], stateDir, spawner: again.spawner, ...system })
    assert.equal(again.calls.length, 0)
    assert.equal(window.reused, true)
    assert.equal(window.pid, 700)
    assert.deepEqual(system.signals, [])
  })
})

test("a recorded pid the OS reused for another command is never signalled", async () => {
  await withState(async (stateDir) => {
    const first = fakeSpawner([800])
    await openTerminalWindow({ key: "server", title: "qa-dashboard", terminal: "kitty", args: [], stateDir, spawner: first.spawner, ...fakeSystem({}) })
    const system = fakeSystem({ commands: { 800: "/bin/zsh -l" }, table: [{ pid: 801, ppid: 800 }] })
    const second = fakeSpawner([810])
    const window = await openTerminalWindow({ key: "server", title: "qa-dashboard", terminal: "kitty", args: [], stateDir, replace: true, spawner: second.spawner, ...system })
    assert.deepEqual(system.signals, [])
    assert.equal(second.calls.length, 1)
    assert.equal(window.pid, 810)
  })
})

test("a window that already exited is not signalled, and a new one is spawned", async () => {
  await withState(async (stateDir) => {
    const first = fakeSpawner([900])
    await openTerminalWindow({ key: "server", title: "qa-dashboard", terminal: "kitty", args: [], stateDir, spawner: first.spawner, ...fakeSystem({}) })
    const system = fakeSystem({ commands: {} })
    const second = fakeSpawner([910])
    await openTerminalWindow({ key: "server", title: "qa-dashboard", terminal: "kitty", args: [], stateDir, replace: true, spawner: second.spawner, ...system })
    assert.deepEqual(system.signals, [])
    assert.equal(second.calls.length, 1)
  })
})

test("treeOf lists a window and its descendants once, even with a repeated link", () => {
  const table = [{ pid: 2, ppid: 1 }, { pid: 3, ppid: 2 }, { pid: 4, ppid: 3 }, { pid: 5, ppid: 9 }]
  assert.deepEqual(treeOf(2, table), [2, 3, 4])
})
