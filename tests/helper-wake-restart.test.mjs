import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  ensureHelperWakeWatcher,
  helperWakeCommandMatches,
  helperWakeRestartStatus,
  parseWatcherPidRecord,
  restartHelperWakeWatcher,
} from "../src/helper-wake-restart.mjs"

async function withRepo(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-wake-restart-"))
  const stateDir = join(root, "state")
  await mkdir(join(root, "scripts"), { recursive: true })
  await mkdir(join(root, "src"), { recursive: true })
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(root, "scripts", "helper-wake.mjs"), "// synthetic watcher code\n")
  await writeFile(join(root, "src", "helper-wake.mjs"), "// synthetic watcher code\n")
  try { await run({ root, stateDir }) }
  finally { await rm(root, { recursive: true, force: true }) }
}

function fakeProcesses(root, rows) {
  const byPid = new Map(rows.map((row) => [row.pid, { ...row }]))
  return {
    byPid,
    listPids: async () => [...byPid.keys()],
    isAlive: async (pid) => Boolean(byPid.get(pid)?.alive),
    processCommand: async (pid) => byPid.get(pid)?.command || "",
    processCwd: async (pid) => byPid.get(pid)?.cwd || root,
    signal: (pid, signal) => {
      assert.equal(signal, "SIGTERM")
      const row = byPid.get(pid)
      if (row) row.alive = false
    },
  }
}

test("matches only the exact watcher command rooted in this repository", async () => {
  await withRepo(async ({ root }) => {
    assert.equal(helperWakeCommandMatches(`node ${join(root, "scripts", "helper-wake.mjs")} --watch`, "/elsewhere", root), true)
    assert.equal(helperWakeCommandMatches("node scripts/helper-wake.mjs --watch", root, root), true)
    assert.equal(helperWakeCommandMatches("node scripts/helper-wake.mjs --watch", "", root), false)
    assert.equal(helperWakeCommandMatches("node scripts/helper-wake.mjs --watch", null, root), false)
    assert.equal(helperWakeCommandMatches("node scripts/helper-wake.mjs --once", root, root), false)
    assert.equal(helperWakeCommandMatches("node /other/scripts/helper-wake.mjs --watch", "/other", root), false)
    assert.equal(helperWakeCommandMatches("node scripts/helper-wake.mjs --watch extra", root, root), false)
  })
})

test("pid records keep the pid line compatible and parse mtime and start time", () => {
  assert.deepEqual(parseWatcherPidRecord("42\n1234\n2026-10-27T22:00:00.000Z\n"), {
    pid: 42, codeMtimeMs: 1234, startedAt: "2026-10-27T22:00:00.000Z",
  })
  assert.deepEqual(parseWatcherPidRecord("42\n"), { pid: 42, codeMtimeMs: null, startedAt: null })
})

test("restart signals only verified same-root watchers, then waits for the new started log", async () => {
  await withRepo(async ({ root, stateDir }) => {
    const logPath = join(stateDir, "helper-wake.log")
    const pidPath = join(stateDir, "helper-wake.pid")
    await writeFile(logPath, `${JSON.stringify({ event: "watcher_started", timestamp: "old" })}\n`)
    await writeFile(pidPath, "11\n100\nold-start\n")
    const processes = fakeProcesses(root, [
      { pid: 11, alive: true, command: `node ${join(root, "scripts", "helper-wake.mjs")} --watch`, cwd: root },
      { pid: 22, alive: true, command: "node /other/scripts/helper-wake.mjs --watch", cwd: "/other" },
      { pid: 33, alive: true, command: `node ${join(root, "scripts", "helper-wake.mjs")} --once`, cwd: root },
    ])
    const signals = []
    const result = await restartHelperWakeWatcher({
      repoRoot: root,
      stateDir,
      ...processes,
      signal: (pid, signal) => { signals.push([pid, signal]); processes.signal(pid, signal) },
      now: () => 100,
      sleep: async () => {},
      spawnWatcher: async () => {
        const startedAt = "2026-10-27T22:30:00.000Z"
        processes.byPid.set(44, {
          pid: 44,
          alive: true,
          command: `node ${join(root, "scripts", "helper-wake.mjs")} --watch`,
          cwd: root,
        })
        await writeFile(pidPath, `44\n200\n${startedAt}\n`)
        await writeFile(logPath, `${await readFile(logPath, "utf8")}${JSON.stringify({ event: "watcher_started", timestamp: startedAt })}\n`)
        return { pid: 44, child: { exitCode: null, signalCode: null } }
      },
    })
    assert.deepEqual(signals, [[11, "SIGTERM"]])
    assert.deepEqual(result, { old_pids: [11], new_pid: 44, started_at: "2026-10-27T22:30:00.000Z" })
  })
})

test("status reports verified running pids and stale code mtime", async () => {
  await withRepo(async ({ root, stateDir }) => {
    await writeFile(join(stateDir, "helper-wake.pid"), "51\n1\nold-start\n")
    const processes = fakeProcesses(root, [
      { pid: 51, alive: true, command: `node ${join(root, "scripts", "helper-wake.mjs")} --watch`, cwd: root },
      { pid: 52, alive: true, command: "node /other/scripts/helper-wake.mjs --watch", cwd: "/other" },
    ])
    const result = await helperWakeRestartStatus({ repoRoot: root, stateDir, ...processes })
    assert.deepEqual(result.running_pids, [51])
    assert.equal(result.started_at, "old-start")
    assert.equal(result.code_version, 1)
    assert.equal(result.stale_code, true)
  })
})

test("status compares the rounded code mtime the watcher records", async () => {
  await withRepo(async ({ root, stateDir }) => {
    const codePath = join(root, "src", "helper-wake.mjs")
    // A sub-millisecond mtime, recorded with Math.floor, is not stale.
    await utimes(codePath, 1_700_000_000.1234, 1_700_000_000.1234)
    const recorded = Math.floor((await stat(codePath)).mtimeMs)
    await writeFile(join(stateDir, "helper-wake.pid"), `51\n${recorded}\nstart\n`)
    const processes = fakeProcesses(root, [
      { pid: 51, alive: true, command: `node ${join(root, "scripts", "helper-wake.mjs")} --watch`, cwd: root },
    ])
    assert.equal((await helperWakeRestartStatus({ repoRoot: root, stateDir, ...processes })).stale_code, false)
    await utimes(codePath, 1_700_000_005, 1_700_000_005)
    assert.equal((await helperWakeRestartStatus({ repoRoot: root, stateDir, ...processes })).stale_code, true)
  })
})

test("ensure leaves a healthy watcher alone", async () => {
  const result = await ensureHelperWakeWatcher({
    readStatus: async () => ({ running_pids: [7], started_at: "s", stale_code: false }),
    restart: async () => assert.fail("must not restart a healthy watcher"),
  })
  assert.deepEqual(result, { action: "running", pids: [7], started_at: "s" })
})

test("ensure starts a watcher when none is running", async () => {
  const result = await ensureHelperWakeWatcher({
    readStatus: async () => ({ running_pids: [], started_at: null, stale_code: false }),
    restart: async () => ({ old_pids: [], new_pid: 9, started_at: "new" }),
  })
  assert.deepEqual(result, { action: "started", pids: [9], started_at: "new" })
})

test("ensure restarts a watcher that runs stale code, unless told not to", async () => {
  const readStatus = async () => ({ running_pids: [7], started_at: "s", stale_code: true })
  const restarted = await ensureHelperWakeWatcher({
    readStatus,
    restart: async () => ({ old_pids: [7], new_pid: 8, started_at: "new" }),
  })
  assert.deepEqual(restarted, { action: "restarted", pids: [8], started_at: "new" })
  const kept = await ensureHelperWakeWatcher({
    readStatus,
    restartStale: false,
    restart: async () => assert.fail("restartStale false must not restart"),
  })
  assert.equal(kept.action, "running")
})

test("restart never escalates beyond SIGTERM when a verified watcher will not exit", async () => {
  await withRepo(async ({ root, stateDir }) => {
    const pidPath = join(stateDir, "helper-wake.pid")
    await writeFile(pidPath, "61\n100\nold-start\n")
    const processes = fakeProcesses(root, [
      { pid: 61, alive: true, command: `node ${join(root, "scripts", "helper-wake.mjs")} --watch`, cwd: root },
    ])
    const signals = []
    let clock = 0
    await assert.rejects(restartHelperWakeWatcher({
      repoRoot: root,
      stateDir,
      ...processes,
      timeoutMs: 1_000,
      pollMs: 500,
      now: () => clock,
      sleep: async (milliseconds) => { clock += milliseconds },
      signal: (pid, signal) => signals.push([pid, signal]),
      spawnWatcher: async () => assert.fail("must not start alongside a live old watcher"),
    }), /did not stop within 1000ms/)
    assert.deepEqual(signals, [[61, "SIGTERM"]])
  })
})
