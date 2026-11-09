import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const MODULE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
function defaultRoot() {
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: MODULE_ROOT, encoding: "utf8",
    }).trim()
    return resolve(dirname(commonDir))
  } catch {
    return MODULE_ROOT
  }
}
const DEFAULT_ROOT = defaultRoot()
export const PROFILE_NAMES = Object.freeze(["opencode", "claude-team", "claude-enterprise"])

// Root discovery must remain available even when another setting is invalid.
// The full configuration object validates all values at the point of use.
export function rootEnvironment(env = process.env) {
  return { QA_DASHBOARD_ROOT: env.QA_DASHBOARD_ROOT || DEFAULT_ROOT }
}

export const QA_DASHBOARD_ENV_NAMES = Object.freeze([
  "QA_DASHBOARD_AGENT",
  "QA_DASHBOARD_AGENT_NAME",
  "QA_DASHBOARD_API_PORT",
  "QA_DASHBOARD_APPEND_SCRIPT",
  "QA_DASHBOARD_BOOT_ENSURE",
  "QA_DASHBOARD_CLAUDE_ENTERPRISE_DIR",
  "QA_DASHBOARD_CLAUDE_TEAM_DIR",
  "QA_DASHBOARD_DISABLE_NOTIFICATIONS",
  "QA_DASHBOARD_HELPER_WAKE_INTERVAL_MS",
  "QA_DASHBOARD_MASTER_AGENT_NAME",
  "QA_DASHBOARD_MASTER_PROFILE",
  "QA_DASHBOARD_MAX_PARALLEL_CHORES",
  "QA_DASHBOARD_OPENCODE_DB",
  "QA_DASHBOARD_PROTECTED_PANE_ID",
  "QA_DASHBOARD_ORCHESTRATOR_TARGET",
  "QA_DASHBOARD_READ_TIMEOUT_MS",
  "QA_DASHBOARD_ROOT",
  "QA_DASHBOARD_SNAPSHOT_DIR",
  "QA_DASHBOARD_STATE_DIR",
  "QA_DASHBOARD_TERMINAL_BIN",
  "QA_DASHBOARD_TEST_API_ONLY",
  "QA_DASHBOARD_WAKE_CPU_GUARD",
  "QA_DASHBOARD_WAKE_EVENT_ID",
  "QA_DASHBOARD_WAKE_EXCLUDE",
  "QA_DASHBOARD_WAKE_MODE",
  "QA_DASHBOARD_WAKE_NOTIFY",
  "QA_DASHBOARD_WEB_PORT",
  "QA_DASHBOARD_WORKTREE_ROOT",
])

const CONFIG_ENV_NAMES = Object.freeze([
  ...QA_DASHBOARD_ENV_NAMES,
  "ANTHROPIC_API_KEY", "AWS_PROFILE",
  "GH_BIN", "GIT_BIN", "HERDR_AGENT_NAME", "HERDR_BIN_PATH", "HERDR_ENV", "HERDR_PANE_ID",
  "HOME", "KITTY_BIN", "NPM_BIN", "PROGRESS_EVENT_LOG", "PUBLISH_AGENT",
  "TAR_BIN", "TMPDIR", "WORKDAY_INVENTORY_SCRIPT",
])

const SECRET_NAMES = /(?:API_KEY|ACCESS_SECRET|ACCESS_ID|TOKEN|PASSWORD|EMAIL)$/i

function readJson(root, name) {
  const path = join(root, "config", name)
  try { return JSON.parse(readFileSync(path, "utf8")) }
  catch (error) {
    if (error.code === "ENOENT" && root !== DEFAULT_ROOT) return readJson(DEFAULT_ROOT, name)
    throw new Error(`cannot load ${path}: ${error.message}`, { cause: error })
  }
}

export function validateProfilesConfig(profiles) {
  if (!profiles || typeof profiles !== "object" || !PROFILE_NAMES.includes(profiles.defaultProfile)) {
    throw new Error("config/profiles.json has an invalid defaultProfile")
  }
  for (const name of PROFILE_NAMES) {
    const profile = profiles.profiles?.[name]
    if (!profile || typeof profile.label !== "string" || typeof profile.masterAgentName !== "string"
      || !["opencode", "claude"].includes(profile.kind) || typeof profile.launchCommand !== "string"
      || !profile.environment || typeof profile.environment !== "object"
      || !["low", "high", "expensive"].includes(profile.costTier)) {
      throw new Error(`config/profiles.json has an invalid profile: ${name}`)
    }
    for (const capability of ["gh", "slack", "mcp"]) {
      if (typeof profile.capabilities?.[capability] !== "boolean") {
        throw new Error(`config/profiles.json has an invalid ${name} capability: ${capability}`)
      }
    }
    if (Object.values(profile.environment).some((value) => typeof value !== "string")) {
      throw new Error(`config/profiles.json has invalid ${name} environment values`)
    }
  }
  return profiles
}

function checkHandoffConfig(handoff, profiles) {
  if (!handoff || !PROFILE_NAMES.includes(handoff.profile) || !profiles.profiles[handoff.profile]
    || typeof handoff.model !== "string" || !handoff.model.trim()
    || typeof handoff.defaultAgentName !== "string" || !handoff.defaultAgentName.trim()
    || typeof handoff.label !== "string" || !handoff.label.trim()) {
    throw new Error("config/handoff.json is invalid")
  }
  return handoff
}

function integerSetting(value, fallback, name, min, max) {
  const number = value == null || value === "" ? fallback : Number(value)
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`)
  }
  return number
}

function booleanSetting(value, fallback, name) {
  if (value == null || value === "") return fallback
  if (["1", "true", "yes", "on"].includes(String(value).toLowerCase())) return true
  if (["0", "false", "no", "off"].includes(String(value).toLowerCase())) return false
  throw new Error(`${name} must be true or false`)
}

function optional(value, fallback = null) {
  return value == null || value === "" ? fallback : value
}

function configDefaults({ root, home, profiles }) {
  const defaultProfile = profiles.defaultProfile
  const defaultAgentName = profiles.profiles[defaultProfile].masterAgentName
  return {
    QA_DASHBOARD_AGENT: null,
    QA_DASHBOARD_AGENT_NAME: null,
    QA_DASHBOARD_API_PORT: "4318",
    QA_DASHBOARD_APPEND_SCRIPT: join(root, "scripts", "append-progress-event.mjs"),
    QA_DASHBOARD_ROOT: root,
    QA_DASHBOARD_BOOT_ENSURE: "1",
    QA_DASHBOARD_CLAUDE_ENTERPRISE_DIR: join(home, ".claude"),
    QA_DASHBOARD_CLAUDE_TEAM_DIR: join(home, ".claude-team"),
    QA_DASHBOARD_DISABLE_NOTIFICATIONS: "0",
    QA_DASHBOARD_HELPER_WAKE_INTERVAL_MS: "60000",
    QA_DASHBOARD_MASTER_AGENT_NAME: defaultAgentName,
    QA_DASHBOARD_MASTER_PROFILE: defaultProfile,
    QA_DASHBOARD_MAX_PARALLEL_CHORES: "3",
    QA_DASHBOARD_OPENCODE_DB: join(home, ".local", "share", "opencode", "opencode.db"),
    QA_DASHBOARD_ORCHESTRATOR_TARGET: defaultAgentName,
    QA_DASHBOARD_PROTECTED_PANE_ID: null,
    QA_DASHBOARD_READ_TIMEOUT_MS: "5000",
    QA_DASHBOARD_SNAPSHOT_DIR: null,
    QA_DASHBOARD_STATE_DIR: join(home, ".local", "state", "qa-dashboard"),
    QA_DASHBOARD_TERMINAL_BIN: null,
    QA_DASHBOARD_TEST_API_ONLY: "0",
    QA_DASHBOARD_WAKE_CPU_GUARD: "on",
    QA_DASHBOARD_WAKE_EVENT_ID: null,
    QA_DASHBOARD_WAKE_EXCLUDE: "",
    QA_DASHBOARD_WAKE_MODE: "router",
    QA_DASHBOARD_WAKE_NOTIFY: "0",
    QA_DASHBOARD_WEB_PORT: "4317",
    QA_DASHBOARD_WORKTREE_ROOT: join(dirname(root), `${basename(root)}-worktrees`),
    HERDR_BIN_PATH: "herdr",
    GH_BIN: "gh",
    GIT_BIN: "git",
    HOME: home,
    NPM_BIN: "npm",
    PROGRESS_EVENT_LOG: join(root, "chores", "events.jsonl"),
    TAR_BIN: "tar",
    TMPDIR: tmpdir(),
    WORKDAY_INVENTORY_SCRIPT: join(home, ".claude", "skills", "workday-manager", "scripts", "fetch_workday.py"),
  }
}

export function getConfig({ env = process.env, root = DEFAULT_ROOT, home = env.HOME || homedir(), platform = process.platform,
  handoff: handoffOverride, profiles: profilesOverride } = {}) {
  const repoRoot = resolve(root)
  const profiles = validateProfilesConfig(profilesOverride || readJson(repoRoot, "profiles.json"))
  const handoff = checkHandoffConfig(handoffOverride || readJson(repoRoot, "handoff.json"), profiles)
  const defaults = configDefaults({ root: repoRoot, home, profiles })
  const environment = { ...env }
  for (const name of CONFIG_ENV_NAMES) {
    if (environment[name] == null || environment[name] === "") {
      if (Object.hasOwn(defaults, name)) environment[name] = defaults[name] == null ? "" : defaults[name]
    }
  }
  const selectedProfile = String(environment.QA_DASHBOARD_MASTER_PROFILE || profiles.defaultProfile)
  if (!PROFILE_NAMES.includes(selectedProfile) || !profiles.profiles[selectedProfile]) {
    throw new Error(`QA_DASHBOARD_MASTER_PROFILE must be one of: ${PROFILE_NAMES.join(", ")}`)
  }
  if (env.QA_DASHBOARD_MASTER_AGENT_NAME == null || env.QA_DASHBOARD_MASTER_AGENT_NAME === "") {
    environment.QA_DASHBOARD_MASTER_AGENT_NAME = profiles.profiles[selectedProfile].masterAgentName
  }
  if (env.QA_DASHBOARD_ORCHESTRATOR_TARGET == null || env.QA_DASHBOARD_ORCHESTRATOR_TARGET === "") {
    environment.QA_DASHBOARD_ORCHESTRATOR_TARGET = environment.QA_DASHBOARD_MASTER_AGENT_NAME
  }

  const apiPort = integerSetting(environment.QA_DASHBOARD_API_PORT, 4318, "QA_DASHBOARD_API_PORT", 1, 65535)
  const webPort = integerSetting(environment.QA_DASHBOARD_WEB_PORT, 4317, "QA_DASHBOARD_WEB_PORT", 1, 65535)
  const maxParallelChores = integerSetting(environment.QA_DASHBOARD_MAX_PARALLEL_CHORES, 3, "QA_DASHBOARD_MAX_PARALLEL_CHORES", 1, 3)
  const helperWakeIntervalMs = integerSetting(environment.QA_DASHBOARD_HELPER_WAKE_INTERVAL_MS, 60_000, "QA_DASHBOARD_HELPER_WAKE_INTERVAL_MS", 1, 3_600_000)
  const readTimeoutMs = integerSetting(environment.QA_DASHBOARD_READ_TIMEOUT_MS, 5_000, "QA_DASHBOARD_READ_TIMEOUT_MS", 1, 120_000)
  const wakeMode = String(environment.QA_DASHBOARD_WAKE_MODE)
  if (!new Set(["router", "poll"]).has(wakeMode)) throw new Error("QA_DASHBOARD_WAKE_MODE must be router or poll")
  const cpuGuard = String(environment.QA_DASHBOARD_WAKE_CPU_GUARD)
  if (!new Set(["on", "off"]).has(cpuGuard)) throw new Error("QA_DASHBOARD_WAKE_CPU_GUARD must be on or off")

  const settings = Object.freeze({
    home,
    root: optional(environment.QA_DASHBOARD_ROOT, repoRoot),
    stateDir: environment.QA_DASHBOARD_STATE_DIR,
    apiPort,
    webPort,
    masterProfile: selectedProfile,
    masterAgentName: environment.QA_DASHBOARD_MASTER_AGENT_NAME,
    orchestratorTarget: environment.QA_DASHBOARD_ORCHESTRATOR_TARGET,
    maxParallelChores,
    helperWakeIntervalMs,
    readTimeoutMs,
    wakeMode,
    wakeCpuGuard: cpuGuard,
    wakeNotify: booleanSetting(environment.QA_DASHBOARD_WAKE_NOTIFY, false, "QA_DASHBOARD_WAKE_NOTIFY"),
    notificationsDisabled: booleanSetting(environment.QA_DASHBOARD_DISABLE_NOTIFICATIONS, false, "QA_DASHBOARD_DISABLE_NOTIFICATIONS"),
    testApiOnly: booleanSetting(environment.QA_DASHBOARD_TEST_API_ONLY, false, "QA_DASHBOARD_TEST_API_ONLY"),
    bootEnsure: booleanSetting(environment.QA_DASHBOARD_BOOT_ENSURE, true, "QA_DASHBOARD_BOOT_ENSURE"),
    snapshotDir: optional(environment.QA_DASHBOARD_SNAPSHOT_DIR, join(environment.QA_DASHBOARD_STATE_DIR, "snapshots")),
    terminalBin: optional(environment.QA_DASHBOARD_TERMINAL_BIN || environment.KITTY_BIN),
    worktreeRoot: environment.QA_DASHBOARD_WORKTREE_ROOT,
    claudeTeamDir: environment.QA_DASHBOARD_CLAUDE_TEAM_DIR,
    claudeEnterpriseDir: environment.QA_DASHBOARD_CLAUDE_ENTERPRISE_DIR,
    opencodeDb: environment.QA_DASHBOARD_OPENCODE_DB,
    platform,
  })
  return Object.freeze({ root: repoRoot, defaults: Object.freeze(defaults), environment: Object.freeze(environment), settings, handoff, profiles })
}

export const createConfig = getConfig

export const config = Object.freeze({
  get environment() { return getConfig().environment },
  get settings() { return getConfig().settings },
  get defaults() { return getConfig().defaults },
  get handoff() { return getConfig().handoff },
  get profiles() { return getConfig().profiles },
})

export function printableConfig(config = getConfig()) {
  const environment = Object.fromEntries(CONFIG_ENV_NAMES.map((name) => {
    const value = config.environment[name] ?? null
    if (SECRET_NAMES.test(name) && value) return [name, "<masked>"]
    return [name, value === "" ? null : value]
  }))
  return {
    root: config.root,
    settings: config.settings,
    handoff: config.handoff,
    profiles: config.profiles,
    environment,
  }
}
