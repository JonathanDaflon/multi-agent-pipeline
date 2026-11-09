import { execFile, spawn } from "node:child_process"
import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { createDashboardController } from "./dashboard-process.mjs"
import { readHelperWakeStatus } from "./helper-wake-status.mjs"
import { openTerminalWindow } from "./terminal-window.mjs"
import { PROFILE_NAMES, getConfig } from "./core/config.mjs"
import { resolveRepoRoot } from "./repo-root.mjs"

const execFileAsync = promisify(execFile)
const USAGE = "Usage: qa-dashboard-control.mjs <status|restart|herdr> [--master-profile=<profile>]"

export function parseDashboardControlArgs(argv, defaultProfile = "opencode") {
  const [action, ...args] = argv
  if (!["status", "restart", "herdr"].includes(action)) throw new Error(USAGE)
  const profiles = args.filter((arg) => arg.startsWith("--master-profile="))
  if (profiles.length > 1 || args.some((arg) => !arg.startsWith("--master-profile="))) throw new Error(USAGE)
  const masterProfile = profiles[0]?.slice("--master-profile=".length) || defaultProfile
  if (!PROFILE_NAMES.includes(masterProfile)) throw new Error(`Unknown master profile: ${masterProfile}`)
  return { action, masterProfile }
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`
}

function statusText(status, watcherStatus = null) {
  let output = `PID: ${status.pid || "not running"}\nAPI port: ${status.apiPort}\nWeb port: ${status.webPort}\nLog path: ${status.logPath}\n`
  if (watcherStatus) {
    output += `Wake watcher PID: ${watcherStatus.pid || "not running"}\n`
    output += `Wake watcher last cycle: ${watcherStatus.lastCycleAt || "never"}\n`
    output += `Wake watcher last error: ${watcherStatus.lastError || "none"}\n`
    output += `Wake watcher started at: ${watcherStatus.startedAt || "unknown"}\n`
    output += `Wake watcher code: ${watcherStatus.staleCode ? "stale code" : watcherStatus.codeMtimeMs ? "current" : "unknown"}\n`
  }
  return output
}

export async function runDashboardControl(argv, {
  scriptUrl = import.meta.url,
  config: suppliedConfig,
  runCommand = execFileAsync,
  spawnCommand = spawn,
  signalProcess = (pid, signal) => process.kill(Number(pid), signal),
  readWakeStatus = readHelperWakeStatus,
  controllerFactory = createDashboardController,
} = {}) {
  const root = resolveRepoRoot(scriptUrl)
  const appConfig = suppliedConfig || getConfig({ root })
  const { action, masterProfile } = parseDashboardControlArgs(argv, appConfig.settings.masterProfile)
  const stateDir = appConfig.settings.stateDir
  const logPath = join(stateDir, "server.log")
  const apiPort = appConfig.settings.apiPort
  const webPort = appConfig.settings.webPort

  async function listPids(port) {
    try {
      const { stdout } = await runCommand("lsof", ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" })
      return stdout.trim().split(/\s+/).filter(Boolean)
    } catch (error) {
      if (error.code === 1) return []
      throw new Error("Could not inspect dashboard port listeners")
    }
  }

  async function getProcessInfo(pid) {
    const [commandResult, cwdResult] = await Promise.all([
      runCommand("ps", ["-ww", "-p", pid, "-o", "command="], { encoding: "utf8" }),
      runCommand("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"], { encoding: "utf8" }),
    ])
    const cwd = cwdResult.stdout.split(/\r?\n/).find((line) => line.startsWith("n"))?.slice(1) || ""
    return { command: commandResult.stdout.trim(), cwd }
  }

  async function ensureHerdrWindow() {
    try { await runCommand("pgrep", ["-f", "kitty.* --title herdr "]); return false }
    catch (error) { if (error.code !== 1) throw error }
    const terminal = appConfig.settings.terminalBin
      || (process.platform === "darwin" ? "/Applications/kitty.app/Contents/MacOS/kitty" : "kitty")
    const child = spawnCommand(terminal, ["--title", "herdr ", "--directory", root, appConfig.environment.HERDR_BIN_PATH], {
      cwd: root, env: appConfig.environment, detached: true, stdio: "ignore",
    })
    child.unref?.()
    return true
  }

  async function launchServer({ root: serverRoot, logPath: outputPath }) {
    await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 })
    const terminal = appConfig.settings.terminalBin
      || (process.platform === "darwin" ? "/Applications/kitty.app/Contents/MacOS/kitty" : "kitty")
    await ensureHerdrWindow()
    const serverEnv = { ...appConfig.environment, QA_DASHBOARD_MASTER_PROFILE: masterProfile }
    const shellScript = `${shellQuote(process.execPath)} server.mjs 2>&1 | tee -a ${shellQuote(outputPath)}`
    // Each restart closes the previous server window and everything under it. close_on_child_death
    // alone left the shell and tee running after the server died, so every restart kept a window.
    const window = await openTerminalWindow({
      key: "server",
      title: "qa-dashboard",
      terminal,
      args: [
        "--start-as=minimized", "-o", "close_on_child_death=yes", "--title", "qa-dashboard",
        "--directory", serverRoot, "/bin/sh", "-c", shellScript,
      ],
      cwd: serverRoot,
      env: serverEnv,
      stateDir,
      replace: true,
      spawner: spawnCommand,
    })
    return new Promise((resolveChild, rejectChild) => {
      window.child.once("error", rejectChild)
      window.child.once("spawn", () => resolveChild({ pid: window.child.pid }))
    })
  }

  if (action === "herdr") return { stdout: `${await ensureHerdrWindow() ? "Opened Herdr window" : "Herdr window already open"}\n`, exitCode: 0 }
  const controller = controllerFactory({
    root, apiPort, webPort, logPath, listPids, getProcessInfo, signalProcess, launchServer,
  })
  if (action === "status") {
    const [status, watcherStatus] = await Promise.all([
      controller.status(), readWakeStatus({ stateDir }),
    ])
    return { stdout: statusText(status, watcherStatus), exitCode: watcherStatus.alive ? 0 : 3 }
  }
  return { stdout: `${statusText(await controller.restart())}`, exitCode: 0 }
}
