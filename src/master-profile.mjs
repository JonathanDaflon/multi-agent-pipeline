import { lstat, mkdir, readFile, readlink, symlink } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { PROFILE_NAMES, config, getConfig, validateProfilesConfig } from "./core/config.mjs"
import { createHerdr, parseResult } from "./herdr/herdr.mjs"
import { assertClaudeSeatProfile, expandHome } from "./seat-profile.mjs"

const PRODUCTION_NAME = /\b(?:prod|production)\b/i

export async function loadMasterProfiles(path) {
  if (!path) return { defaultProfile: config.profiles.defaultProfile, profiles: config.profiles.profiles }
  const parsed = JSON.parse(await readFile(path, "utf8"))
  return validateProfilesConfig(parsed)
}

export function profileEnvironment(profileName, profile, { home = getConfig().settings.home, handoffModel = config.handoff.model }) {
  const replacements = {
    HOME: home,
    HANDOFF_MODEL: handoffModel,
    MASTER_PROFILE: profileName,
    MASTER_AGENT_NAME: profile.masterAgentName,
  }
  const environment = {}
  for (const [key, template] of Object.entries(profile.environment)) {
    environment[key] = template.replace(/\$\{([A-Z_]+)\}/g, (match, name) => replacements[name] ?? match)
  }
  return environment
}

function environmentValue(agent, key) {
  const sources = [agent.environment, agent.env, agent.env_vars, agent.envVars]
  for (const source of sources) {
    if (source && !Array.isArray(source) && typeof source === "object" && typeof source[key] === "string") {
      return source[key]
    }
    if (Array.isArray(source)) {
      const assignment = source.find((item) => typeof item === "string" && item.startsWith(`${key}=`))
      if (assignment) return assignment.slice(key.length + 1)
    }
  }
  return ""
}

export function agentProfile(agent) {
  const kind = agent?.agent || agent?.kind || ""
  if (kind.toLowerCase() === "opencode") return "opencode"
  if (kind.toLowerCase() !== "claude") return null
  const explicitProfile = agent.profile || agent.master_profile || environmentValue(agent, "QA_DASHBOARD_MASTER_PROFILE")
  return PROFILE_NAMES.includes(explicitProfile) ? explicitProfile : null
}

export function recordedAgentProfile(agent, events = []) {
  const profileEvent = [...events].reverse().find((event) =>
    ["helper_started", "agent_status_changed", "agent_profile_recorded"].includes(event.event_type)
    && PROFILE_NAMES.includes(event.profile)
    && (agent.pane_id ? event.pane_id === agent.pane_id : event.agent_name === agent.name)
  )
  return profileEvent?.profile || null
}

export function isProductionName(value) {
  const normalized = String(value || "").toLowerCase().replace(/non[-_.]?prod/g, "")
  return PRODUCTION_NAME.test(normalized)
}

export function assertClaudeTeamLaunchSafe({ awsProfile, kubectlContext, log = console.error }) {
  const awsValue = String(awsProfile || "(unset)")
  const contextValue = String(kubectlContext || "(unavailable)")
  const reason = !kubectlContext
    ? "the current Kubernetes context could not be verified"
    : isProductionName(awsProfile) || isProductionName(kubectlContext)
      ? "a production AWS profile or Kubernetes context is active"
      : null
  if (reason) {
    const message = `Refusing Claude Team launch because ${reason}. AWS_PROFILE=${awsValue}; kubectl current-context=${contextValue}.`
    log(message)
    throw new Error(message)
  }
}

export function parsedResult(stdout) {
  return parseResult(stdout)
}

export function defaultRun(args, env = config.environment, timeout = 10_000) {
  return createHerdr({ env, timeoutMs: timeout }).raw(args, { env, timeoutMs: timeout })
}

export function serializedEnvironment(environment) {
  return Object.entries(environment).flatMap(([key, value]) => ["--env", `${key}=${value}`])
}

export function launchCommand(profile, home) {
  return profile.launchCommand.replace(/^~(?=\/)/, home)
}

async function ensureClaudeLauncherShim(profileName, profile, { home, stateDir }) {
  const launcher = launchCommand(profile, home)
  const directory = join(stateDir, "agent-launchers", profileName)
  const shim = join(directory, "claude")
  await mkdir(directory, { recursive: true, mode: 0o700 })
  try {
    const info = await lstat(shim)
    if (!info.isSymbolicLink() || await readlink(shim) !== launcher) {
      throw new Error(`Refusing to replace the Claude launcher shim at ${shim}`)
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error
    await symlink(launcher, shim)
  }
  return directory
}

export async function masterLaunchEnvironment(profileName, profile, {
  home = getConfig().settings.home,
  handoffModel = config.handoff.model,
  stateDir = getConfig().settings.stateDir,
  commandEnv = config.environment,
} = {}) {
  const environment = profileEnvironment(profileName, profile, { home, handoffModel })
  if (profile.kind !== "claude") return environment

  // Hard fail before any file is written: a Claude launch always names its profile's config dir.
  const configDir = assertClaudeSeatProfile(profileName, profile.configDir)
  environment.CLAUDE_CONFIG_DIR = expandHome(configDir, home)
  const launcherDirectory = await ensureClaudeLauncherShim(profileName, profile, { home, stateDir })
  environment.PATH = [launcherDirectory, commandEnv.PATH].filter(Boolean).join(delimiter)
  if (profileName === "claude-team") {
    const noCloud = join(home, ".claude-team", "no-cloud")
    Object.assign(environment, {
      AWS_PROFILE: "",
      AWS_DEFAULT_PROFILE: "",
      AWS_ACCESS_KEY_ID: "",
      AWS_SECRET_ACCESS_KEY: "",
      AWS_SESSION_TOKEN: "",
      KUBECONFIG: join(noCloud, "kubeconfig"),
      AWS_CONFIG_FILE: join(noCloud, "aws-config"),
      AWS_SHARED_CREDENTIALS_FILE: join(noCloud, "aws-credentials"),
    })
  }
  return environment
}

export async function ensureMasterAgent({
  profileName,
  profile,
  handoffModel,
  home = getConfig().settings.home,
  repoRoot,
  stateDir = getConfig().settings.stateDir,
  parentPaneId,
  paneDirection = "right",
  commandArgs = [],
  // Names the master ran under before a seat rename; a live agent under one of them is reused.
  legacyNames = [],
  run = defaultRun,
  commandEnv = config.environment,
  beforeLaunch = async () => {},
}) {
  const env = { ...commandEnv }
  if (profile.kind === "claude") delete env.ANTHROPIC_API_KEY

  const agentResult = await run(["agent", "list"], env)
  if (agentResult.error) throw new Error(agentResult.stderr?.trim() || agentResult.error.message)
  const agents = parsedResult(agentResult.stdout).agents || []
  const existing = agents.find((agent) => agent.name === profile.masterAgentName || legacyNames.includes(agent.name))
  if (existing) {
    if (!existing.pane_id) throw new Error(`Herdr did not return a pane id for ${profile.masterAgentName}`)
    return {
      paneId: existing.pane_id,
      reused: true,
      status: existing.agent_status || existing.status || "unknown",
    }
  }

  await beforeLaunch()
  const anchorPaneId = parentPaneId || env.HERDR_PANE_ID
  if (env.HERDR_ENV !== "1" || !anchorPaneId) {
    throw new Error(`Cannot start ${profile.label}: qa-dashboard must run inside a Herdr-managed pane`)
  }
  const launchEnvironment = await masterLaunchEnvironment(profileName, profile, {
    home, handoffModel, stateDir, commandEnv: env,
  })
  const split = await run([
    "pane", "split", anchorPaneId,
    "--direction", paneDirection,
    "--cwd", repoRoot,
    "--no-focus",
    ...serializedEnvironment(launchEnvironment),
  ], env)
  if (split.error) {
    throw new Error(split.stderr?.trim() || split.error.message || `Herdr could not create a pane for ${profile.label}`)
  }
  const paneId = parsedResult(split.stdout).pane?.pane_id

  if (!paneId) throw new Error(`Herdr did not return the ${profile.label} pane id`)
  const start = await run([
    "agent", "start", profile.masterAgentName, "--kind", profile.kind,
    "--pane", paneId, "--timeout", "90000",
    ...(commandArgs.length ? ["--", ...commandArgs] : []),
  ], env, 100_000)
  if (start.error) {
    const detail = start.stderr?.trim() || start.error.message || `Herdr could not start ${profile.label}`
    const listed = await run(["agent", "list"], env)
    if (!listed.error) {
      const agents = parsedResult(listed.stdout).agents || []
      if (!agents.some((agent) => agent.name === profile.masterAgentName && agent.pane_id === paneId)) {
        await run(["pane", "close", paneId], env)
      }
    }
    throw new Error(detail)
  }
  return { paneId, reused: false }
}

function countStatuses(value, counts) {
  if (Array.isArray(value)) {
    counts.records += value.length
    for (const item of value) countStatuses(item, counts)
    return
  }
  if (!value || typeof value !== "object") return
  for (const [key, child] of Object.entries(value)) {
    if (["status", "state", "stage"].includes(key) && typeof child === "string") {
      counts.statuses[child] = (counts.statuses[child] || 0) + 1
    }
    countStatuses(child, counts)
  }
}

export function summarizeForClaudeTeam(report) {
  const views = {}
  for (const [name, view] of Object.entries(report.views || {})) {
    const counts = { records: 0, statuses: {} }
    if (view.ok !== false) countStatuses(view.data ?? view, counts)
    views[name] = {
      ok: view.ok !== false,
      counts: { records: counts.records },
      statuses: counts.statuses,
    }
  }
  return {
    capturedAt: report.capturedAt,
    masterProfile: "claude-team",
    views,
    note: "Claude Team receives counts and statuses only. Route task, Slack, kubeconfig, and .env content to eligible helpers.",
  }
}
