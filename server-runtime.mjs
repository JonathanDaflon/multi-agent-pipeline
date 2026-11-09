import { createServer } from "node:http"
import { execFile, spawn } from "node:child_process"
import { appendFile, mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { WebSocket } from "ws"
import { createServer as createViteServer } from "vite"
import { parseArgs } from "node:util"
import { closeHerdrPane } from "./src/herdr-pane-close.mjs"
import { createPaneCloseCoordinator } from "./src/pane-close-coordinator.mjs"
import { appendProgressEvent } from "./src/progress-events.mjs"
import { readProgressBoard, readProgressEvents, readChoreRecords, readTaskFolderStage } from "./src/progress-board.mjs"
import { claimSeat, legacyNamesFor, loadSeats, seatRoster } from "./src/core/seats.mjs"
import { taskBoardStage } from "./src/task-stages.mjs"
import { agentProfile, assertClaudeTeamLaunchSafe, ensureMasterAgent, recordedAgentProfile } from "./src/master-profile.mjs"
import { layerHealth } from "./src/layer-health.mjs"
import { loadLayerWorld, readTaskFolders, readWatcher } from "./src/layer-world.mjs"
import { linkPrsToTasks, routerStats, sourceFreshness, suggestStage } from "./src/work-layer.mjs"
import { stopChoreWorker } from "./src/chore-control.mjs"
import { readHelperWakeStatus } from "./src/helper-wake-status.mjs"
import { ensureHelperWakeWatcher } from "./src/helper-wake-restart.mjs"
import { HELPER_WAKE_CPU_THRESHOLD, cpuLoadRatio } from "./src/helper-wake.mjs"
import { createUsageRunner, defaultSources, readUsage } from "./src/usage.mjs"
import { CONTEXT_REFRESH_MS, readClaudeContext, readOpenCodeContext } from "./src/agent-context.mjs"
import { agentState } from "./src/agent-state.mjs"
import { createHerdr } from "./src/herdr/herdr.mjs"
import { handleManagedWorkDecision, handleManagedWorkGet } from "./src/managed-work-api.mjs"
import { loadAgentRoles, withNamingFields } from "./src/agent-names.mjs"
import { createAgentListCache } from "./src/agent-list-cache.mjs"
import { createProgressFileWatcher } from "./src/progress-file-watcher.mjs"
import { getConfig } from "./src/core/config.mjs"
import { createApiHandler } from "./src/server/api.mjs"
import { createTerminalProxy } from "./src/server/terminal.mjs"

export async function startDashboardServer() {
const HOST = "127.0.0.1"
const REPO_ROOT = dirname(fileURLToPath(import.meta.url))
const APP_CONFIG = getConfig({ root: REPO_ROOT })
const DASHBOARD_STATE_DIR = APP_CONFIG.settings.stateDir
const HANDOFF_CONFIG = APP_CONFIG.handoff
const AGENT_ROLES = await loadAgentRoles()
const MASTER_PROFILES = APP_CONFIG.profiles
const MASTER_PROFILE_ID = APP_CONFIG.settings.masterProfile
const MASTER_PROFILE = MASTER_PROFILES.profiles[MASTER_PROFILE_ID]
if (!MASTER_PROFILE) throw new Error(`Unknown master profile: ${MASTER_PROFILE_ID}`)
const SEATS = await loadSeats(join(REPO_ROOT, "config", "seats.json"))
const TASK_MASTER_AGENT_NAME = SEATS.roles["task-master"].names[0]
const TASK_MASTER_PROFILE_ID = "claude-team"
const TASK_MASTER_PROFILE = {
  ...MASTER_PROFILES.profiles[TASK_MASTER_PROFILE_ID],
  label: "Task Master (Claude Team)",
  masterAgentName: TASK_MASTER_AGENT_NAME,
}
const TASK_MASTER_MODEL = "claude-haiku-5-5"
const MASTER_BOOT_PROMPT = "Boot as the qa-dashboard master: follow the Boot section of .claude/skills/master/SKILL.md."
const API_PORT = APP_CONFIG.settings.apiPort
const WEB_PORT = APP_CONFIG.settings.webPort
const DASHBOARD_PORTS = [API_PORT, WEB_PORT]
const HERDR_BIN = APP_CONFIG.environment.HERDR_BIN_PATH
const herdr = createHerdr({ bin: HERDR_BIN, env: APP_CONFIG.environment, timeoutMs: 10_000 })
const agentListCache = createAgentListCache({ load: () => herdr.list() })
const DASHBOARD_MASTER_AGENT_NAME = MASTER_PROFILE.masterAgentName
const INVENTORY_SCRIPT = APP_CONFIG.environment.WORKDAY_INVENTORY_SCRIPT
const { values } = parseArgs({ options: { open: { type: "boolean", default: false } } })
const CHORE_STATUS_SCRIPT = join(REPO_ROOT, "scripts", "set-chore-status.mjs")

const contextCache = new Map()
let workdayCache = { at: 0, data: undefined, error: undefined }
const usageRunner = createUsageRunner({ busy: () => cpuLoadRatio() > HELPER_WAKE_CPU_THRESHOLD })
let helperWakeEnsure
let helperWakeTimer
let progressFileWatcher
const HELPER_WAKE_HEALTH_INTERVAL_MS = 60_000
let defaultAgentPaneId
let defaultAgentStartupAttempted = false
let defaultAgentStartupPromise
let defaultAgentStartupError
let taskMasterStartupAttempted = false
let taskMasterStartupPromise
let taskMasterStartupError
const closePaneOnce = createPaneCloseCoordinator()

function sendJson(response, status, value) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  })
  response.end(JSON.stringify(value))
}

function run(program, args, timeout = 10_000, maxBuffer = 2 * 1024 * 1024, env = APP_CONFIG.environment) {
  return new Promise((resolve) => {
    execFile(program, args, { encoding: "utf8", timeout, maxBuffer, env }, (error, stdout, stderr) => {
      resolve({ error: error ?? undefined, stdout: stdout ?? "", stderr: stderr ?? "" })
    })
  })
}

async function readJsonBody(request, maxBytes = 2_048) {
  let body = ""
  for await (const chunk of request) {
    body += chunk.toString("utf8")
    if (body.length > maxBytes) throw new Error("request body too large")
  }
  try { return JSON.parse(body || "{}") }
  catch { throw new Error("invalid JSON body") }
}

function localDashboardOrigin(request) {
  const origin = request.headers.origin
  return !origin || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
}

function validChoreSlug(slug) {
  return typeof slug === "string" && slug.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)
}

function isFinishedStatus(status) {
  return new Set(["done", "complete", "completed", "closed", "cancelled", "canceled"])
    .has(String(status || "").toLowerCase().replace(/[^a-z]/g, ""))
}

async function currentChore(slug) {
  const records = await readChoreRecords(join(REPO_ROOT, "chores", "wip"))
  return records.find((record) => record.slug === slug)
}

async function setChoreStatusFromScript(slug, status) {
  const result = await run(process.execPath, [CHORE_STATUS_SCRIPT, slug, status], 15_000)
  if (result.error) throw new Error(result.stderr.trim() || result.error.message)
  try { return JSON.parse(result.stdout) }
  catch { throw new Error("Chore status script returned invalid JSON") }
}

async function getAgents(force = false) {
  return agentListCache.get(force)
}

// Context percent from local usage data only, never from pane output. One read per
// agent per CONTEXT_REFRESH_MS; null when no transcript or database row matches the cwd.
async function agentContext(agent) {
  if (!agent.cwd || !["claude", "opencode"].includes(agent.agent)) return null
  const cached = contextCache.get(agent.pane_id)
  if (cached && Date.now() - cached.at < CONTEXT_REFRESH_MS) return cached.context
  const sources = defaultSources()
  const context = await (agent.agent === "opencode"
    ? readOpenCodeContext(sources.opencode.dbPath, agent.cwd, { sessionId: agent.agent_session?.value })
    : readClaudeContext({ configDirs: [sources["claude-team"].configDir, sources["claude-enterprise"].configDir], cwd: agent.cwd, sessionId: agent.agent_session?.value })
  ).catch(() => null)
  contextCache.set(agent.pane_id, { at: Date.now(), context })
  return context
}

async function ensureDefaultAgent() {
  if (defaultAgentStartupAttempted) return defaultAgentStartupPromise
  if (defaultAgentStartupPromise) return defaultAgentStartupPromise
  defaultAgentStartupAttempted = true
  defaultAgentStartupPromise = (async () => {
    if (MASTER_PROFILE.kind === "claude" && APP_CONFIG.environment.ANTHROPIC_API_KEY !== undefined) {
      console.warn(`Warning: ANTHROPIC_API_KEY is set. It will not be passed to the ${MASTER_PROFILE.label} master.`)
    }
    const result = await ensureMasterAgent({
      profileName: MASTER_PROFILE_ID,
      legacyNames: legacyNamesFor("work-manager", SEATS),
      profile: MASTER_PROFILE,
      handoffModel: HANDOFF_CONFIG.model,
      home: APP_CONFIG.settings.home,
      repoRoot: REPO_ROOT,
      stateDir: DASHBOARD_STATE_DIR,
      parentPaneId: APP_CONFIG.environment.HERDR_PANE_ID,
      paneDirection: "right",
      commandEnv: APP_CONFIG.environment,
      run: (args, env = APP_CONFIG.environment, timeout = 10_000) => herdr.raw(args, { env, timeoutMs: timeout }),
      beforeLaunch: MASTER_PROFILE_ID === "claude-team" ? assertTeamLaunchSafe : undefined,
    })
    defaultAgentPaneId = result.paneId
    await recordMasterProfile(result, DASHBOARD_MASTER_AGENT_NAME, MASTER_PROFILE_ID)
    await occupyMasterSeat({ seat: SEATS.roles["work-manager"].names[0], result, profile: MASTER_PROFILE_ID, fallbackModel: HANDOFF_CONFIG.model })
    await promptMasterBoot(DASHBOARD_MASTER_AGENT_NAME, result)
    defaultAgentStartupError = undefined
  })().catch((error) => {
    defaultAgentStartupError = error.message || `Could not start the ${MASTER_PROFILE.label} master agent`
    console.error(defaultAgentStartupError)
  }).finally(() => {
    defaultAgentStartupPromise = undefined
  })
  return defaultAgentStartupPromise
}

// A freshly launched master runs its boot at once instead of waiting for the user to
// type it. A reused master is already booted and is not prompted again. The text is
// static, so it is safe for the Claude Team task master.
async function promptMasterBoot(agentName, result) {
  if (result.reused) return
  try { await herdr.prompt(agentName, MASTER_BOOT_PROMPT) }
  catch (error) { console.error(`Could not send the boot prompt to ${agentName}: ${error.message || error}`) }
}

async function assertTeamLaunchSafe() {
  const context = await run("kubectl", ["config", "current-context"], 8_000, 64 * 1024)
  assertClaudeTeamLaunchSafe({
    awsProfile: APP_CONFIG.environment.AWS_PROFILE,
    kubectlContext: context.error ? "" : context.stdout.trim(),
  })
}

async function recordMasterProfile(result, agentName, profile) {
  const status = result.status || (result.reused ? "unknown" : "starting")
  const agentEventPath = join(REPO_ROOT, "chores", "events.jsonl")
  const latestProfileEvent = (await readProgressEvents(agentEventPath)).reverse().find((event) =>
    event.event_type === "agent_status_changed" && event.pane_id === result.paneId
  )
  if (latestProfileEvent?.profile === profile) return
  await appendProgressEvent({
    event_type: "agent_status_changed",
    item_type: "agent",
    item_id: result.paneId,
    source_agent: "qa-dashboard",
    source: "master-profile-launch",
    summary: `${result.reused ? "Configured" : "Started"} ${profile} master agent`,
    agent_name: agentName,
    pane_id: result.paneId,
    profile,
    agent_state: agentState(status),
    herdr_status: status,
  }, { eventPath: agentEventPath })
}

async function occupyMasterSeat({ seat, result, profile, fallbackModel }) {
  agentListCache.invalidate()
  const agents = await herdr.list()
  const agent = agents.find((candidate) => candidate.pane_id === result.paneId)
  if (!agent) throw new Error(`Herdr does not list the ${seat} pane ${result.paneId}`)
  const model = agent.model || agent.model_id || fallbackModel
  if (!model) throw new Error(`Herdr did not report a model for the ${seat} seat`)
  await claimSeat({
    repoRoot: REPO_ROOT,
    seat,
    paneId: result.paneId,
    profile,
    model,
    seats: SEATS,
    listAgents: () => herdr.list(),
  })
  agentListCache.invalidate()
}

// The watcher is shared by the masters and helpers, not owned by the server: it is
// started only when no verified watcher runs, restarted when it runs stale code,
// and left running when the dashboard stops.
function keepHelperWakeWatcher() {
  if (helperWakeEnsure) return helperWakeEnsure
  helperWakeEnsure = ensureHelperWakeWatcher({ repoRoot: REPO_ROOT, stateDir: DASHBOARD_STATE_DIR })
    .then((result) => {
      if (result.action !== "running") console.warn(`Helper wake watcher ${result.action} (pid ${result.pids.join(",")}).`)
      return result
    }, (error) => {
      console.error(`Could not start helper wake watcher: ${error.message || error}`)
      return { action: "failed", error: error.message || String(error) }
    })
    .finally(() => { helperWakeEnsure = undefined })
  return helperWakeEnsure
}

async function ensureTaskMasterAgent() {
  if (taskMasterStartupAttempted) return taskMasterStartupPromise
  if (taskMasterStartupPromise) return taskMasterStartupPromise
  taskMasterStartupAttempted = true
  taskMasterStartupPromise = (async () => {
    const result = await ensureMasterAgent({
      profileName: TASK_MASTER_PROFILE_ID,
      legacyNames: legacyNamesFor("task-master", SEATS),
      profile: TASK_MASTER_PROFILE,
      handoffModel: HANDOFF_CONFIG.model,
      home: APP_CONFIG.settings.home,
      repoRoot: REPO_ROOT,
      stateDir: DASHBOARD_STATE_DIR,
      parentPaneId: defaultAgentPaneId || APP_CONFIG.environment.HERDR_PANE_ID,
      paneDirection: "down",
      commandArgs: ["--model", TASK_MASTER_MODEL],
      commandEnv: APP_CONFIG.environment,
      run: (args, env = APP_CONFIG.environment, timeout = 10_000) => herdr.raw(args, { env, timeoutMs: timeout }),
      beforeLaunch: assertTeamLaunchSafe,
    })
    await recordMasterProfile(result, TASK_MASTER_AGENT_NAME, TASK_MASTER_PROFILE_ID)
    await occupyMasterSeat({
      seat: TASK_MASTER_AGENT_NAME,
      result,
      profile: TASK_MASTER_PROFILE_ID,
      fallbackModel: TASK_MASTER_MODEL,
    })
    await promptMasterBoot(TASK_MASTER_AGENT_NAME, result)
    taskMasterStartupError = undefined
  })().catch((error) => {
    taskMasterStartupError = error.message || "Could not start the task master"
    console.error(taskMasterStartupError)
  }).finally(() => {
    taskMasterStartupPromise = undefined
  })
  return taskMasterStartupPromise
}

async function getWorkday(force = false) {
  if (!force && Date.now() - workdayCache.at < 60_000) return workdayCache
  const result = await run("python3", [INVENTORY_SCRIPT], 30_000, 5 * 1024 * 1024)
  try {
    const data = JSON.parse(result.stdout)
    const sourceErrors = Object.entries(data.sources ?? [])
      .filter(([, source]) => source.status !== "ok")
      .map(([name]) => `${name} unavailable`)
    const itemErrors = (data.errors ?? []).map((item) => item.message).filter(Boolean)
    workdayCache = {
      at: Date.now(),
      data,
      error: [...sourceErrors, ...itemErrors].join("; ") || undefined,
    }
  } catch {
    workdayCache = {
      at: Date.now(),
      data: undefined,
      error: result.error?.message || result.stderr.trim() || "Workday inventory returned invalid JSON.",
    }
  }
  return workdayCache
}

let terminalProxy
const services = {
  HOST, API_PORT, WEB_PORT, DASHBOARD_PORTS, APP_CONFIG, REPO_ROOT,
  repoRoot: REPO_ROOT, herdr, herdrBin: HERDR_BIN, agentListCache,
  DASHBOARD_MASTER_AGENT_NAME, MASTER_PROFILE_ID, MASTER_PROFILE, AGENT_ROLES, SEATS,
  readUsage, readHelperWakeStatus, getWorkday, getAgents, readProgressBoard,
  loadLayerWorld, layerHealth, readTaskFolders, readWatcher, readProgressEvents,
  linkPrsToTasks, routerStats, sourceFreshness, suggestStage, handleManagedWorkGet,
  handleManagedWorkDecision, readTaskFolderStage, taskBoardStage, currentChore,
  appendProgressEvent, readChoreRecords,
  withNamingFields, agentState, agentProfile, recordedAgentProfile, seatRoster,
  agentContext, ensureDefaultAgent,
  get defaultAgentPaneId() { return defaultAgentPaneId },
  set defaultAgentPaneId(value) { defaultAgentPaneId = value },
  get defaultAgentStartupAttempted() { return defaultAgentStartupAttempted },
  set defaultAgentStartupAttempted(value) { defaultAgentStartupAttempted = value },
  get defaultAgentStartupError() { return defaultAgentStartupError },
  set defaultAgentStartupError(value) { defaultAgentStartupError = value },
  taskMasterStartupError, closePaneOnce, closeHerdrPane,
  localDashboardOrigin, readJsonBody, validChoreSlug,
  isFinishedStatus, setChoreStatus: setChoreStatusFromScript, stopChoreWorker,
  notifyProgressChanged: () => {
    for (const websocket of terminalProxy?.wss.clients || []) {
      if (websocket.readyState === WebSocket.OPEN) websocket.send(JSON.stringify({ type: "changed", scope: "progress" }))
    }
  },
}
terminalProxy = createTerminalProxy(services)
const { wss } = terminalProxy
const api = createServer(createApiHandler(services))
api.on("upgrade", terminalProxy.handleUpgrade)

async function startProgressFileWatcher() {
  const choresDir = join(REPO_ROOT, "chores")
  const eventsPath = join(choresDir, "events.jsonl")
  const wipDir = join(choresDir, "wip")
  await mkdir(wipDir, { recursive: true })
  await appendFile(eventsPath, "", { encoding: "utf8", mode: 0o600 })
  progressFileWatcher = createProgressFileWatcher({
    repoRoot: REPO_ROOT,
    onChange: () => {
      for (const websocket of wss.clients) {
        if (websocket.readyState === WebSocket.OPEN) websocket.send(JSON.stringify({ type: "changed", scope: "progress" }))
      }
    },
  })
}

if (APP_CONFIG.settings.testApiOnly) {
  await startProgressFileWatcher()
  await new Promise((resolveListen, rejectListen) => {
    api.once("error", rejectListen)
    api.listen(API_PORT, HOST, resolveListen)
  })
  console.log(`qa-dashboard test API: http://${HOST}:${API_PORT}`)
  const stopTestServer = async () => {
    await progressFileWatcher?.close()
    for (const websocket of wss.clients) websocket.close()
    api.close(() => process.exit(0))
  }
  process.once("SIGINT", () => void stopTestServer())
  process.once("SIGTERM", () => void stopTestServer())
} else {
  const vite = await createViteServer({
    configFile: false,
    server: {
      host: HOST,
      port: WEB_PORT,
      strictPort: true,
      proxy: {
        "/api": `http://${HOST}:${API_PORT}`,
        "/ws": { target: `ws://${HOST}:${API_PORT}`, ws: true },
      },
    },
    appType: "spa",
  })

  await api.listen(API_PORT, HOST)
  await vite.listen()
  await startProgressFileWatcher()
  const watcherReady = keepHelperWakeWatcher()
  usageRunner.start()
  helperWakeTimer = setInterval(() => void keepHelperWakeWatcher(), HELPER_WAKE_HEALTH_INTERVAL_MS)
  helperWakeTimer.unref?.()
  // The masters boot after the watcher check, so their first status sees wakes running.
  void watcherReady.then(() => ensureDefaultAgent()).then(() => ensureTaskMasterAgent())
  const url = `http://${HOST}:${WEB_PORT}`
  console.log(`qa-dashboard API: http://${HOST}:${API_PORT}`)
  console.log(`qa-dashboard UI:  ${url}`)

  if (values.open) {
    const opener = spawn("open", [url], { detached: true, stdio: "ignore" })
    opener.unref()
  }

  let shuttingDown = false
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    await progressFileWatcher?.close()
    usageRunner.stop()
    if (helperWakeTimer) clearInterval(helperWakeTimer)
    for (const websocket of wss.clients) websocket.close()
    await vite.close()
    await new Promise((resolve) => api.close(resolve))
    process.exit(0)
  }
  process.on("SIGINT", () => void shutdown())
  process.on("SIGTERM", () => void shutdown())
}

}
