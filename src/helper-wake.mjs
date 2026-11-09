import { mkdir, open, readFile, rm, stat } from "node:fs/promises"
import { cpus, loadavg } from "node:os"
import { fileURLToPath } from "node:url"
import { getConfig } from "./core/config.mjs"
import { startWakeRouterWatcher } from "./wake-router-runtime.mjs"
import { runWatcherCycle } from "./watcher/cycle.mjs"
import { logWake, readState, statePaths, stateDirectory, writeState } from "./watcher/state.mjs"
import { HELPER_WAKE_INTERVAL_MS, HELPER_WAKE_MAX_INTERVAL_MS, HELPER_WAKE_MIN_INTERVAL_MS } from "./watcher/constants.mjs"

// The watcher shell: the pid lock, the backoff and the loop live here. The cycle itself is in
// src/watcher/cycle.mjs; its steps are in src/watcher/steps/.
export { interactiveReady, wakeExcludedNames } from "./wake-eligibility.mjs"
export {
  HELPER_WAKE_COOLDOWN_MS, HELPER_WAKE_CPU_THRESHOLD, HELPER_WAKE_INTERVAL_MS, HELPER_WAKE_MAX_INTERVAL_MS,
  HELPER_WAKE_MIN_INTERVAL_MS, PROTECTED_PANE_ID,
} from "./watcher/constants.mjs"
export { cpuLoadRatio } from "./watcher/steps/usage.mjs"

const defaultSleep = (milliseconds) => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds))
export const HELPER_WAKE_CODE_PATH = fileURLToPath(import.meta.url)
const runHelperWakeCycle = runWatcherCycle
export { runHelperWakeCycle }

export function helperWakeInterval(value = getConfig().settings.helperWakeIntervalMs) {
  const requested = Number(value)
  if (!Number.isFinite(requested) || requested <= 0) return HELPER_WAKE_INTERVAL_MS
  return Math.min(HELPER_WAKE_MAX_INTERVAL_MS, Math.max(HELPER_WAKE_MIN_INTERVAL_MS, Math.floor(requested)))
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

export async function acquireWatcherLock(stateDir, {
  pid = process.pid,
  isAlive = processAlive,
  codePath = HELPER_WAKE_CODE_PATH,
  startedAt = new Date().toISOString(),
} = {}) {
  const paths = statePaths(stateDir)
  await mkdir(paths.directory, { recursive: true, mode: 0o700 })
  const codeMtime = await stat(codePath).then((file) => Math.floor(file.mtimeMs)).catch(() => null)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const handle = await open(paths.pid, "wx", 0o600)
      await handle.writeFile(`${pid}\n${codeMtime ?? ""}\n${startedAt}\n`, "utf8")
      await handle.close()
      return { acquired: true, pidPath: paths.pid }
    } catch (error) {
      if (error.code !== "EEXIST") throw error
      let currentPid = Number.parseInt(await readFile(paths.pid, "utf8").catch(() => ""), 10)
      if (!Number.isInteger(currentPid)) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 25))
        currentPid = Number.parseInt(await readFile(paths.pid, "utf8").catch(() => ""), 10)
      }
      if (isAlive(currentPid)) return { acquired: false, pidPath: paths.pid, currentPid }
      await rm(paths.pid, { force: true })
    }
  }
  return { acquired: false, pidPath: paths.pid, currentPid: null }
}

export async function releaseWatcherLock(pidPath, pid = process.pid) {
  const currentPid = Number.parseInt(await readFile(pidPath, "utf8").catch(() => ""), 10)
  if (currentPid === pid) await rm(pidPath, { force: true })
}

export async function runHelperWakeOnce({ repoRoot, ...options } = {}) {
  const stateDir = options.stateDir || stateDirectory()
  const lock = await acquireWatcherLock(stateDir)
  if (!lock.acquired) return { prompted: 0, notifications: 0, skipped: "watcher already running" }
  try {
    return await runHelperWakeCycle({ ...options, repoRoot, stateDir })
  } finally {
    await releaseWatcherLock(lock.pidPath)
  }
}

export async function runHelperWakeWatcher({
  repoRoot,
  stateDir = stateDirectory(),
  herdrBin = getConfig().environment.HERDR_BIN_PATH,
  env = getConfig().environment,
  intervalMs = getConfig().environment.QA_DASHBOARD_HELPER_WAKE_INTERVAL_MS,
  loadAverage = loadavg,
  cpuCount = () => cpus().length,
  sleep = defaultSleep,
  runCycle = runHelperWakeCycle,
  maxCycles = Infinity,
  now = Date.now,
} = {}) {
  const paths = statePaths(stateDir)
  const configuredInterval = intervalMs ?? env.QA_DASHBOARD_HELPER_WAKE_INTERVAL_MS
    ?? HELPER_WAKE_INTERVAL_MS
  const initialIntervalMs = helperWakeInterval(configuredInterval)
  let currentIntervalMs = initialIntervalMs
  const lock = await acquireWatcherLock(stateDir)
  if (!lock.acquired) {
    await logWake(paths.log, { event: "already_running", pid: lock.currentPid })
    return false
  }

  let stopping = false
  let cancelSleep = null
  let routerWatcher = null
  const stop = () => {
    stopping = true
    cancelSleep?.()
  }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  try {
    if (runCycle === runHelperWakeCycle && env.QA_DASHBOARD_WAKE_MODE !== "poll") {
      routerWatcher = await startWakeRouterWatcher({ repoRoot, stateDir, env, herdrBin, now, loadAverage, cpuCount })
    }
    await logWake(paths.log, { event: "watcher_started", interval_ms: initialIntervalMs })
    let cycles = 0
    while (!stopping && cycles < maxCycles) {
      let result
      let cycleError = null
      try {
        result = await runCycle({
          repoRoot, stateDir, herdrBin, env, loadAverage, cpuCount,
          seedMasterHistory: cycles === 0,
        })
      } catch (error) {
        cycleError = error
        await logWake(paths.log, { event: "cycle_failed" })
        result = { prompted: 0, notifications: 0 }
      }
      cycles += 1
      if (cycles === 1 && result?.agentListUnavailable) {
        cycleError = new Error("Herdr agent list unavailable")
        await recordCycleStatus(paths.state, now, cycleError)
        await logWake(paths.log, { event: "watcher_start_failed", reason: "Herdr agent list unavailable" })
        return false
      }
      await recordCycleStatus(paths.state, now, cycleError)

      const changed = Number(result?.prompted || 0) > 0 || Number(result?.notifications || 0) > 0
      const waitMs = currentIntervalMs
      if (changed) {
        currentIntervalMs = initialIntervalMs
        await logWake(paths.log, { event: "activity", interval_ms: currentIntervalMs })
      } else {
        currentIntervalMs = Math.min(HELPER_WAKE_MAX_INTERVAL_MS, Math.max(initialIntervalMs, currentIntervalMs * 2))
        if (result?.skipped !== "cpu guard") {
          await logWake(paths.log, { event: "backoff", next_interval_ms: currentIntervalMs })
        }
      }
      if (!stopping && cycles < maxCycles) {
        if (sleep === defaultSleep) {
          await new Promise((resolveSleep) => {
            const timer = setTimeout(() => { cancelSleep = null; resolveSleep() }, waitMs)
            cancelSleep = () => { clearTimeout(timer); cancelSleep = null; resolveSleep() }
          })
        } else {
          let resolveCancelled
          const cancelled = new Promise((resolveSleep) => { resolveCancelled = resolveSleep })
          cancelSleep = () => { cancelSleep = null; resolveCancelled() }
          await Promise.race([sleep(waitMs), cancelled])
          cancelSleep = null
        }
      }
    }
  } finally {
    await routerWatcher?.close()
    process.removeListener("SIGINT", stop)
    process.removeListener("SIGTERM", stop)
    await releaseWatcherLock(lock.pidPath)
    await logWake(paths.log, { event: "watcher_stopped" })
  }
  return true
}

async function recordCycleStatus(path, now, error) {
  const state = await readState(path)
  const timestamp = typeof now === "function" ? now() : Number(now)
  state.last_cycle_at = new Date(timestamp).toISOString()
  // A clean cycle clears the last error so status does not report a stale failure;
  // last_error_at keeps when the most recent failure happened.
  if (error) {
    state.last_error = String(error.message || error || "cycle failed").replace(/[\r\n]+/g, " ").slice(0, 240)
    state.last_error_at = state.last_cycle_at
  } else {
    state.last_error = null
  }
  await writeState(path, state)
}
