import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { readHelperWakeStatus } from "../src/helper-wake-status.mjs"

const execFileAsync = promisify(execFile)
const controlScript = fileURLToPath(new URL("../scripts/qa-dashboard-control.mjs", import.meta.url))

async function withStateDir(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-wake-status-"))
  const stateDir = join(root, "state")
  await mkdir(stateDir, { recursive: true })
  try { await run({ root, stateDir }) }
  finally { await rm(root, { recursive: true, force: true }) }
}

test("watcher status reads pid, last cycle, and last error from state", async () => {
  await withStateDir(async ({ root, stateDir }) => {
    await writeFile(join(stateDir, "helper-wake.pid"), `${process.pid}\n`)
    await writeFile(join(stateDir, "helper-wake-state.json"), JSON.stringify({
      last_cycle_at: "2026-10-27T21:00:00.000Z",
      last_error: "Herdr agent list unavailable",
    }))
    const codePath = join(root, "src", "helper-wake.mjs")
    await mkdir(join(root, "src"), { recursive: true })
    await writeFile(codePath, "// code\n")
    const currentCodeMtimeMs = Math.floor((await stat(codePath)).mtimeMs)
    assert.deepEqual(await readHelperWakeStatus({ stateDir, repoRoot: root }), {
      pid: process.pid,
      alive: true,
      lastCycleAt: "2026-10-27T21:00:00.000Z",
      lastError: "Herdr agent list unavailable",
      startedAt: null,
      codeMtimeMs: null,
      currentCodeMtimeMs,
      staleCode: false,
    })
    await writeFile(join(stateDir, "helper-wake.pid"), `${process.pid}\n1\n2026-10-27T21:00:00.000Z\n`)
    const stale = await readHelperWakeStatus({ stateDir, repoRoot: root })
    assert.equal(stale.staleCode, true)
    assert.equal(stale.startedAt, "2026-10-27T21:00:00.000Z")
  })
})

test("qa-dashboard --status prints watcher health and exits 3 when its pid is dead", async () => {
  await withStateDir(async ({ root, stateDir }) => {
    const bin = join(root, "bin")
    await mkdir(bin)
    const lsof = join(bin, "lsof")
    await writeFile(lsof, "#!/bin/sh\nexit 1\n")
    await chmod(lsof, 0o700)
    await writeFile(join(stateDir, "helper-wake-state.json"), JSON.stringify({
      last_cycle_at: "2026-10-27T21:00:00.000Z",
      last_error: "synthetic watcher error",
    }))
    const env = {
      ...process.env,
      HOME: root,
      PATH: `${bin}:${process.env.PATH}`,
      QA_DASHBOARD_STATE_DIR: stateDir,
    }
    await writeFile(join(stateDir, "helper-wake.pid"), `${process.pid}\n1\n2026-10-27T22:00:00.000Z\n`)
    const healthy = await execFileAsync(process.execPath, [controlScript, "status"], { cwd: root, env, encoding: "utf8" })
    assert.match(healthy.stdout, /Wake watcher PID: \d+/)
    assert.match(healthy.stdout, /Wake watcher last cycle: 2026-10-27T21:00:00\.000Z/)
    assert.match(healthy.stdout, /Wake watcher last error: synthetic watcher error/)
    assert.match(healthy.stdout, /Wake watcher started at: 2026-10-27T22:00:00\.000Z/)
    assert.match(healthy.stdout, /Wake watcher code: stale code/)

    await writeFile(join(stateDir, "helper-wake.pid"), "99999999\n1\n2026-10-27T22:00:00.000Z\n")
    let failure
    try {
      await execFileAsync(process.execPath, [controlScript, "status"], { cwd: root, env, encoding: "utf8" })
    } catch (error) { failure = error }
    assert.equal(failure?.code, 3)
    assert.match(failure.stdout, /Wake watcher PID: 99999999/)
    assert.match(failure.stdout, /Wake watcher last cycle: 2026-10-27T21:00:00\.000Z/)
  })
})
