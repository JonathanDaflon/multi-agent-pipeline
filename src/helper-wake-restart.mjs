import { execFile, spawn } from "node:child_process"
import { mkdir, open, readFile, rm, stat } from "node:fs/promises"
import { basename, isAbsolute, join, resolve } from "node:path"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { getConfig } from "./core/config.mjs"

const execFileAsync = promisify(execFile)
export const HELPER_WAKE_STOP_TIMEOUT_MS = 5_000
export const HELPER_WAKE_POLL_MS = 100
const DEFAULT_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))

export function parseWatcherPidRecord(text = "") {
  const [rawPid, rawCodeMtime, rawStartedAt] = String(text).split(/\r?\n/)
  const pid = Number.parseInt(rawPid, 10)
  const codeMtimeMs = Number(rawCodeMtime)
  return {
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    codeMtimeMs: Number.isFinite(codeMtimeMs) && codeMtimeMs > 0 ? codeMtimeMs : null,
    startedAt: rawStartedAt || null,
  }
}

function commandTokens(command) {
  const tokens = []
  let token = ""
  let quote = null
  let escaped = false
  for (const character of String(command || "")) {
    if (escaped) { token += character; escaped = false; continue }
    if (character === "\\") { escaped = true; continue }
    if (quote) {
      if (character === quote) quote = null
      else token += character
      continue
    }
    if (character === "'" || character === '"') { quote = character; continue }
    if (/\s/.test(character)) {
      if (token) { tokens.push(token); token = "" }
      continue
    }
    token += character
  }
  if (escaped) token += "\\"
  if (token) tokens.push(token)
  return tokens
}

export function helperWakeCommandMatches(command, cwd, repoRoot) {
  const args = commandTokens(command)
  if (args.length !== 3 || args[2] !== "--watch") return false
  if (!/^node(?:\d+(?:\.\d+)*)?$/.test(basename(args[0]))) return false
  const root = resolve(repoRoot)
  const scriptArg = args[1]
  if (!scriptArg.endsWith("scripts/helper-wake.mjs") && !scriptArg.endsWith("scripts\\helper-wake.mjs")) return false
  if (!isAbsolute(scriptArg) && !cwd) return false
  const scriptPath = resolve(isAbsolute(scriptArg) ? scriptArg : cwd, scriptArg)
  return scriptPath === resolve(root, "scripts", "helper-wake.mjs")
}

async function processAlive(pid) {
  try { process.kill(pid, 0); return true }
  catch (error) { return error.code === "EPERM" }
}

async function listPgrepPids() {
  try {
    const { stdout } = await execFileAsync("pgrep", ["-f", "helper-wake[.]mjs.*--watch"], {
      encoding: "utf8", timeout: 5_000, maxBuffer: 256 * 1024,
    })
    return stdout.split(/\s+/).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0)
  } catch (error) {
    if (error.code === 1) return []
    throw new Error(`could not list helper wake processes: ${error.message || error}`)
  }
}

async function processCommand(pid) {
  try {
    return (await execFileAsync("ps", ["-ww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8", timeout: 5_000, maxBuffer: 256 * 1024,
    })).stdout.trim()
  } catch { return "" }
}

async function processCwd(pid) {
  try {
    const { stdout } = await execFileAsync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
      encoding: "utf8", timeout: 5_000, maxBuffer: 256 * 1024,
    })
    return stdout.split(/\r?\n/).find((line) => line.startsWith("n"))?.slice(1) || ""
  } catch { return "" }
}

async function verifiedWatcher(pid, repoRoot, deps) {
  if (!await deps.isAlive(pid)) return false
  const [command, cwd] = await Promise.all([deps.processCommand(pid), deps.processCwd(pid)])
  return helperWakeCommandMatches(command, cwd, repoRoot)
}

export async function findHelperWakePids({
  repoRoot = DEFAULT_ROOT,
  stateDir = getConfig().settings.stateDir,
  readPidFile = (path) => readFile(path, "utf8"),
  listPids = listPgrepPids,
  processCommand: getCommand = processCommand,
  processCwd: getCwd = processCwd,
  isAlive = processAlive,
} = {}) {
  const root = resolve(repoRoot)
  const record = parseWatcherPidRecord(await readPidFile(join(stateDir, "helper-wake.pid")).catch((error) => {
    if (error.code === "ENOENT") return ""
    throw error
  }))
  const candidates = new Set([...(record.pid ? [record.pid] : []), ...await listPids()])
  const deps = { isAlive, processCommand: getCommand, processCwd: getCwd }
  const running = []
  for (const pid of candidates) {
    if (await verifiedWatcher(pid, root, deps)) running.push(pid)
  }
  return running.sort((left, right) => left - right)
}

export async function helperWakeRestartStatus({
  repoRoot = DEFAULT_ROOT,
  stateDir = getConfig().settings.stateDir,
  codePath = join(repoRoot, "src", "helper-wake.mjs"),
  ...dependencies
} = {}) {
  const [runningPids, rawPidRecord, codeStat] = await Promise.all([
    findHelperWakePids({ repoRoot, stateDir, ...dependencies }),
    readFile(join(stateDir, "helper-wake.pid"), "utf8").catch((error) => {
      if (error.code === "ENOENT") return ""
      throw error
    }),
    stat(codePath),
  ])
  const record = parseWatcherPidRecord(rawPidRecord)
  const ownerIsRunning = record.pid != null && runningPids.includes(record.pid)
  // The watcher records Math.floor(mtimeMs); compare the same rounding.
  const currentCodeVersion = Math.floor(codeStat.mtimeMs)
  return {
    running_pids: runningPids,
    started_at: ownerIsRunning ? record.startedAt : null,
    code_version: ownerIsRunning ? record.codeMtimeMs : null,
    current_code_version: currentCodeVersion,
    stale_code: Boolean(ownerIsRunning && record.codeMtimeMs && currentCodeVersion > record.codeMtimeMs),
  }
}

// Start the watcher only when none is running, and restart it when it runs stale
// code. Safe to call from every boot path: a healthy watcher is left alone.
export async function ensureHelperWakeWatcher({
  repoRoot = DEFAULT_ROOT,
  stateDir = getConfig().settings.stateDir,
  restartStale = true,
  readStatus = helperWakeRestartStatus,
  restart = restartHelperWakeWatcher,
  ...dependencies
} = {}) {
  const status = await readStatus({ repoRoot, stateDir, ...dependencies })
  if (status.running_pids.length && !(restartStale && status.stale_code)) {
    return { action: "running", pids: status.running_pids, started_at: status.started_at }
  }
  const action = status.running_pids.length ? "restarted" : "started"
  const result = await restart({ repoRoot, stateDir, ...dependencies })
  return { action, pids: [result.new_pid], started_at: result.started_at }
}

// The watcher is shared infrastructure and has no identity of its own. Whoever
// starts it (a master's boot, the server, the user's shell), it must not inherit that
// pane's agent identity, or the router would treat that agent as itself.
const PANE_IDENTITY_VARS = Object.freeze([
  "HERDR_PANE_ID", "HERDR_TAB_ID", "QA_DASHBOARD_MASTER_AGENT_NAME", "QA_DASHBOARD_MASTER_PROFILE",
])

export function watcherEnv(env = {}, { repoRoot, stateDir } = {}) {
  const clean = { ...env }
  for (const name of PANE_IDENTITY_VARS) delete clean[name]
  return { ...clean, HERDR_ENV: "1", QA_DASHBOARD_ROOT: repoRoot, QA_DASHBOARD_STATE_DIR: stateDir }
}

async function startWatcher({ repoRoot, stateDir, env, spawnProcess = spawn }) {
  const logPath = join(stateDir, "watcher.out")
  const handle = await open(logPath, "a", 0o600)
  try {
    const child = spawnProcess(process.execPath, [join(repoRoot, "scripts", "helper-wake.mjs"), "--watch"], {
      cwd: repoRoot,
      env: watcherEnv(env, { repoRoot, stateDir }),
      detached: true,
      stdio: ["ignore", handle.fd, handle.fd],
    })
    await new Promise((resolveSpawn, rejectSpawn) => {
      child.once("error", rejectSpawn)
      child.once("spawn", resolveSpawn)
    })
    child.unref()
    return { pid: child.pid, child }
  } finally {
    await handle.close()
  }
}

async function waitForWatcherStarted({ logPath, offset, child, readLog, sleep, now, timeoutMs }) {
  const deadline = now() + timeoutMs
  while (now() <= deadline) {
    const contents = await readLog(logPath).catch((error) => {
      if (error.code === "ENOENT") return ""
      throw error
    })
    const text = Buffer.from(contents).subarray(Math.min(offset, Buffer.byteLength(contents))).toString("utf8")
    for (const line of text.split(/\r?\n/).filter(Boolean)) {
      try {
        const event = JSON.parse(line)
        if (event.event === "watcher_started") return event.timestamp || null
      } catch {}
    }
    if (child.exitCode != null || child.signalCode != null) throw new Error("new helper wake watcher exited before startup")
    await sleep(HELPER_WAKE_POLL_MS)
  }
  throw new Error("helper wake watcher did not log watcher_started within five seconds")
}

export async function restartHelperWakeWatcher({
  repoRoot = DEFAULT_ROOT,
  stateDir = getConfig().settings.stateDir,
  env = getConfig().environment,
  timeoutMs = HELPER_WAKE_STOP_TIMEOUT_MS,
  pollMs = HELPER_WAKE_POLL_MS,
  now = Date.now,
  sleep = (milliseconds) => new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds)),
  isAlive = processAlive,
  signal = (pid, sig) => process.kill(pid, sig),
  processCommand: getCommand = processCommand,
  processCwd: getCwd = processCwd,
  listPids = listPgrepPids,
  readPidFile = (path) => readFile(path, "utf8"),
  readLog = (path) => readFile(path, "utf8"),
  removePidFile = (path) => rm(path, { force: true }),
  spawnWatcher = startWatcher,
} = {}) {
  const root = resolve(repoRoot)
  const state = resolve(stateDir)
  await mkdir(state, { recursive: true, mode: 0o700 })
  const pidPath = join(state, "helper-wake.pid")
  const logPath = join(state, "helper-wake.log")
  const beforePidContents = await readPidFile(pidPath).catch((error) => {
    if (error.code === "ENOENT") return ""
    throw error
  })
  const currentLog = await readLog(logPath).catch((error) => {
    if (error.code === "ENOENT") return ""
    throw error
  })
  const logOffset = Buffer.byteLength(currentLog)
  const oldPids = await findHelperWakePids({
    repoRoot: root, stateDir: state, readPidFile, listPids,
    processCommand: getCommand, processCwd: getCwd, isAlive,
  })
  const deps = { isAlive, processCommand: getCommand, processCwd: getCwd }
  const signalled = []
  for (const pid of oldPids) {
    // Verify a second time immediately before signalling to protect against PID reuse.
    if (!await verifiedWatcher(pid, root, deps)) continue
    try { signal(pid, "SIGTERM"); signalled.push(pid) }
    catch (error) { if (error.code !== "ESRCH") throw error }
  }

  const deadline = now() + timeoutMs
  while (signalled.length && now() <= deadline) {
    const stillRunning = []
    for (const pid of signalled) if (await verifiedWatcher(pid, root, deps)) stillRunning.push(pid)
    if (!stillRunning.length) break
    if (now() >= deadline) throw new Error(`helper wake watcher did not stop within ${timeoutMs}ms: ${stillRunning.join(",")}`)
    await sleep(Math.min(pollMs, deadline - now()))
  }
  for (const pid of signalled) {
    if (await verifiedWatcher(pid, root, deps)) throw new Error(`helper wake watcher did not stop within ${timeoutMs}ms: ${pid}`)
  }

  const previousRecord = parseWatcherPidRecord(beforePidContents)
  if (previousRecord.pid && !signalled.includes(previousRecord.pid)
    && !await verifiedWatcher(previousRecord.pid, root, deps)) {
    const currentPidContents = await readPidFile(pidPath).catch((error) => {
      if (error.code === "ENOENT") return null
      throw error
    })
    // Clear only the stale lock generation we read. Never signal its PID.
    if (currentPidContents === beforePidContents) await removePidFile(pidPath)
  }

  const started = await spawnWatcher({ repoRoot: root, stateDir: state, env })
  const startedAt = await waitForWatcherStarted({
    logPath, offset: logOffset, child: started.child,
    readLog, sleep, now, timeoutMs,
  })
  const currentRecord = parseWatcherPidRecord(await readPidFile(pidPath).catch((error) => {
    if (error.code === "ENOENT") return ""
    throw error
  }))
  if (currentRecord.pid !== started.pid) throw new Error("new helper wake watcher did not own its pid file")
  if (!await verifiedWatcher(started.pid, root, deps)) throw new Error("new helper wake PID does not match the watcher command")
  return { old_pids: signalled, new_pid: started.pid, started_at: startedAt || currentRecord.startedAt }
}
