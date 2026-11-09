// The only module that runs the Herdr CLI.
//
// Every caller gets the same client: typed methods for the commands the
// dashboard uses, one parser for Herdr's JSON (which wraps results in
// `result` on some commands and not on others), and one error shape. `raw`
// never throws and returns { ok, stdout, stderr, error }; the typed methods
// throw a HerdrError with the command and stderr attached.

import { execFile, spawn } from "node:child_process"
import { promisify } from "node:util"
import { getConfig } from "../core/config.mjs"

const execFileAsync = promisify(execFile)

export const DEFAULT_TIMEOUT_MS = 15_000
export const DEFAULT_MAX_BUFFER = 2 * 1024 * 1024

export class HerdrError extends Error {
  constructor(message, { args = [], stdout = "", stderr = "", code = null, cause } = {}) {
    super(message, cause ? { cause } : undefined)
    this.name = "HerdrError"
    this.args = args
    this.stdout = stdout
    this.stderr = stderr
    this.code = code
  }
}

export function defaultHerdrBin(env = getConfig().environment) {
  return env.HERDR_BIN_PATH
}

// Herdr prints either { result: {...} } or the object itself.
export function resultOf(value) {
  return value && typeof value === "object" && "result" in value ? value.result : value
}

export function parseResult(stdout, args = []) {
  try {
    return resultOf(JSON.parse(stdout))
  } catch (error) {
    throw new HerdrError(`Herdr returned invalid JSON for ${args.join(" ") || "command"}`, { args, stdout, cause: error })
  }
}

export function agentsFrom(value) {
  const result = resultOf(value)
  return Array.isArray(result?.agents) ? result.agents : []
}

export function workspacesFrom(value) {
  const result = resultOf(value)
  return Array.isArray(result?.workspaces) ? result.workspaces : []
}

export function paneFrom(value) {
  const result = resultOf(value)
  return { paneId: result?.root_pane?.pane_id || result?.pane?.pane_id || null, tabId: result?.tab?.tab_id || null }
}

function environmentArgs(environment = {}) {
  return Object.entries(environment).flatMap(([key, value]) => ["--env", `${key}=${value}`])
}

export function createHerdr({
  bin = defaultHerdrBin(),
  env = getConfig().environment,
  cwd,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBuffer = DEFAULT_MAX_BUFFER,
  exec = execFileAsync,
  spawnProcess = spawn,
} = {}) {
  // Run a command and never throw.
  async function raw(args, options = {}) {
    try {
      const { stdout, stderr } = await exec(bin, args, {
        encoding: "utf8",
        timeout: options.timeoutMs ?? timeoutMs,
        maxBuffer: options.maxBuffer ?? maxBuffer,
        env: options.env ?? env,
        cwd: options.cwd ?? cwd,
        signal: options.signal,
      })
      return { ok: true, stdout: stdout ?? "", stderr: stderr ?? "", error: undefined, code: 0 }
    } catch (error) {
      return {
        ok: false,
        stdout: error?.stdout ?? "",
        stderr: error?.stderr ?? "",
        error,
        code: typeof error?.code === "number" ? error.code : null,
      }
    }
  }

  // Run a command and throw a HerdrError on failure.
  async function call(args, options = {}) {
    const result = await raw(args, options)
    if (result.ok) return result.stdout
    const detail = result.stderr.trim() || result.error?.message || `Herdr ${args.slice(0, 2).join(" ")} failed`
    throw new HerdrError(detail, { args, stdout: result.stdout, stderr: result.stderr, code: result.code, cause: result.error })
  }

  async function json(args, options) {
    return parseResult(await call(args, options), args)
  }

  async function waitForAgent(name, options = {}) {
    const args = ["agent", "wait", name, "--until", "idle", "--until", "done", "--until", "blocked"]
    const stdout = await call(args, { timeoutMs: 0, ...options })
    let result
    try {
      result = parseResult(stdout, args)
    } catch {
      result = stdout.trim()
    }
    const status = typeof result === "string"
      ? result
      : result?.status || result?.agent_status || result?.state
        || result?.agent?.agent_status || result?.agent?.status
    if (["idle", "done", "blocked"].includes(status)) return status
    throw new HerdrError(`Herdr returned an invalid wait status for ${name}`, { args, stdout })
  }

  return {
    bin,
    raw,
    call,
    json,
    // Visible agents, as Herdr lists them.
    list: (options) => json(["agent", "list"], options).then(agentsFrom),
    wait: waitForAgent,
    prompt: (name, text, options) => call(["agent", "prompt", name, text], options),
    sendKeys: (name, keys, options) => call(["agent", "send-keys", name, keys], options),
    read: (paneId, { lines = 40, source = "visible", format = "text" } = {}, options) =>
      call(["agent", "read", paneId, "--source", source, "--lines", String(lines), "--format", format], options),
    agentStart: ({ name, kind, pane, args = [], timeoutMs: startTimeoutMs }, options = {}) => {
      const cli = ["agent", "start", name, "--kind", kind, "--pane", pane]
      if (startTimeoutMs) cli.push("--timeout", String(startTimeoutMs))
      if (args.length) cli.push("--", ...args)
      return call(cli, { timeoutMs: 100_000, ...options })
    },
    paneSplit: ({ pane, current = false, direction = "right", cwd, environment = {}, focus = false }, options) =>
      json(["pane", "split", ...(pane ? [pane] : []), ...(current ? ["--current"] : []), "--direction", direction,
        ...(cwd ? ["--cwd", cwd] : []), ...(focus ? ["--focus"] : ["--no-focus"]), ...environmentArgs(environment)], options)
        .then(paneFrom),
    workspaceList: (options) => json(["workspace", "list"], options).then(workspacesFrom),
    workspaceCreate: ({ cwd: workspaceCwd, label, environment = {}, focus = false }, options) =>
      json(["workspace", "create", "--cwd", workspaceCwd, "--label", label, ...(focus ? [] : ["--no-focus"]), ...environmentArgs(environment)], options)
        .then(paneFrom),
    tabCreate: ({ workspaceId, cwd: tabCwd, label, environment = {}, focus = false }, options) =>
      json(["tab", "create", "--workspace", workspaceId, "--cwd", tabCwd, "--label", label, ...(focus ? [] : ["--no-focus"]), ...environmentArgs(environment)], options)
        .then(paneFrom),
    tabClose: (tabId, options) => call(["tab", "close", tabId], options),
    paneClose: (paneId, options) => call(["pane", "close", paneId], options),
    paneGet: (paneId, options) => json(["pane", "get", paneId], options),
    // The one streaming command: a long-lived terminal session controller.
    // Returns the child process; the caller owns its stdio (newline-delimited
    // JSON frames on stdout, JSON commands on stdin).
    terminalControl: (paneId, { cols = 100, rows = 32, takeover = true } = {}, options = {}) => {
      const safeCols = Math.max(20, Math.min(240, Math.floor(Number(cols) || 100)))
      const safeRows = Math.max(8, Math.min(120, Math.floor(Number(rows) || 32)))
      const args = ["terminal", "session", "control", paneId, ...(takeover ? ["--takeover"] : []), "--cols", String(safeCols), "--rows", String(safeRows)]
      return spawnProcess(bin, args, { stdio: ["pipe", "pipe", "pipe"], env: options.env ?? env, cwd: options.cwd ?? cwd })
    },
  }
}
