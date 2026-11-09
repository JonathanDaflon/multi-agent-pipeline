#!/usr/bin/env node

import { summarizeForClaudeTeam } from "./master-profile.mjs"
import { agentState, herdrAgentStatus, withAgentState } from "./agent-state.mjs"
import { agentsFrom, createHerdr } from "./herdr/herdr.mjs"
import { getConfig } from "./core/config.mjs"
import { isProtectedPane } from "./core/protected-pane.mjs"

const RESPONSE_LIMIT = 4 * 1024 * 1024

const API_VIEWS = {
  service: "/api/health",
  workday: "/api/workday",
  progress: "/api/progress",
}
const ALL_VIEWS = [...Object.keys(API_VIEWS), "agents", "communication"]

export function parseReadDashboardArgs(args, defaultTarget) {
  const options = {
    views: ["all"],
    format: "json",
    helper: false,
    helperTarget: undefined,
    target: defaultTarget,
    help: false,
  }
  let selectedViews = false

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    const value = () => {
      const next = args[index + 1]
      if (!next || next.startsWith("--")) throw new Error(`${arg} requires a value`)
      index += 1
      return next
    }

    if (arg === "--help" || arg === "-h") options.help = true
    else if (arg === "--view") {
      options.views = value().split(",").filter(Boolean)
      selectedViews = true
    } else if (arg === "--format") options.format = value()
    else if (arg === "--helper") {
      options.helper = true
      const next = args[index + 1]
      if (next && !next.startsWith("--")) {
        options.helperTarget = next
        index += 1
      }
    } else if (arg === "--target") options.target = value()
    else throw new Error(`Unknown option: ${arg}`)
  }

  if (!selectedViews) options.views = ["all"]
  if (!options.views.length || options.views.some((view) => !ALL_VIEWS.includes(view) && view !== "all")) {
    throw new Error(`Unknown view. Choose: ${ALL_VIEWS.join(", ")}`)
  }
  if (!new Set(["json", "text"]).has(options.format)) throw new Error("--format must be json or text")
  return options
}

function parseJson(text) {
  try { return JSON.parse(text) }
  catch { return undefined }
}

async function getView(name, path, { apiBase, timeoutMs, fetchImpl = fetch } = {}) {
  try {
    const response = await fetchImpl(`${apiBase}${path}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text()
    const truncatedText = Buffer.byteLength(text) > RESPONSE_LIMIT ? text.slice(0, RESPONSE_LIMIT) : text
    const data = parseJson(truncatedText) ?? { raw: truncatedText, truncated: truncatedText !== text }
    return { view: name, path, httpStatus: response.status, ok: response.ok, data }
  } catch (error) {
    return { view: name, path, ok: false, error: error.message || String(error) }
  }
}

async function herdrCommand(herdr, args) {
  const result = await herdr.raw(args)
  if (result.ok) return { ok: true, stdout: result.stdout.trim(), data: parseJson(result.stdout) }
  return { ok: false, error: result.error?.message || String(result.error), stderr: result.stderr?.trim() }
}

function herdrAgents(data) {
  return agentsFrom(data)
}

function normalizeAgentList(data) {
  if (Array.isArray(data)) return data.map(withAgentState)
  if (Array.isArray(data?.result?.agents)) {
    return { ...data, result: { ...data.result, agents: data.result.agents.map(withAgentState) } }
  }
  if (Array.isArray(data?.agents)) return { ...data, agents: data.agents.map(withAgentState) }
  return data
}

function redactSecrets(text) {
  return text
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[REDACTED_AWS_KEY]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi, "$1[REDACTED]")
}

async function readHelpers(agentList, selector, { herdr, masterAgentName }) {
  const agents = herdrAgents(agentList)
  const candidates = agents.filter((agent) => agent.name !== masterAgentName && !isProtectedPane(agent.pane_id))
  const selected = selector
    ? candidates.filter((agent) => agent.name === selector || agent.pane_id === selector)
    : candidates
  if (selector && selected.length === 0) return [{ requested: selector, error: "No matching Herdr helper was found." }]
  return Promise.all(selected.map(async (agent) => {
    const output = await herdr.raw(["agent", "read", agent.pane_id, "--source", "visible", "--lines", "40", "--format", "text"])
    return {
      paneId: agent.pane_id,
      name: agent.name,
      agent_state: agentState(herdrAgentStatus(agent)),
      herdr_status: herdrAgentStatus(agent),
      model: agent.tokens?.provider_icon,
      terminalTitle: agent.terminal_title_stripped || agent.terminal_title,
      recentOutput: output.ok ? redactSecrets(output.stdout.trim()) : undefined,
      readError: output.ok ? undefined : output.error?.message || String(output.error),
    }
  }))
}

export async function collectDashboard(options, {
  config = getConfig(),
  herdr = createHerdr({ env: config.environment, timeoutMs: config.settings.readTimeoutMs, maxBuffer: RESPONSE_LIMIT }),
  fetchImpl = fetch,
  now = () => new Date(),
} = {}) {
  const apiBase = `http://127.0.0.1:${config.settings.apiPort}`
  const initialProfile = config.settings.masterProfile
  const masterAgentName = config.settings.masterAgentName
  const timeoutMs = config.settings.readTimeoutMs
  const selectedViews = options.views.includes("all") ? ALL_VIEWS : options.views
  const apiNames = selectedViews.filter((view) => Object.hasOwn(API_VIEWS, view))
  const [apiResults, agentsResult, masterResult] = await Promise.all([
    Promise.all(apiNames.map((name) => getView(name, API_VIEWS[name], { apiBase, timeoutMs, fetchImpl }))),
    selectedViews.includes("agents") || options.helper
      ? herdrCommand(herdr, ["agent", "list"])
      : Promise.resolve(undefined),
    getView("master", "/api/agents", { apiBase, timeoutMs, fetchImpl }),
  ])
  const views = Object.fromEntries(apiResults.map((result) => [result.view, result]))

  if (selectedViews.includes("agents")) {
    views.agents = agentsResult?.ok
      ? { ok: true, data: normalizeAgentList(agentsResult.data ?? agentsResult.stdout) }
      : { ok: false, error: agentsResult?.error || "Herdr agent list was not requested." }
  }
  if (selectedViews.includes("communication")) {
    views.communication = { status: "reserved", note: "The dashboard has no Slack data endpoint." }
  }
  if (options.helper) {
    views.helpers = agentsResult?.ok
      ? { ok: true, data: await readHelpers(agentsResult.data, options.helperTarget, { herdr, masterAgentName }) }
      : { ok: false, error: agentsResult?.error || "Herdr agent list is unavailable." }
  }

  const report = {
    capturedAt: now().toISOString(),
    apiBase,
    masterProfile: config.settings.masterProfile === "claude-team"
      || masterResult.data?.masterProfile === "claude-team"
      ? "claude-team"
      : masterResult.data?.masterProfile || initialProfile,
    masterAgentName: masterResult.data?.masterAgentName || masterAgentName,
    views,
    notAvailableThroughApi: ["browser-side card order", "full terminal scrollback"],
    helperOutputLines: options.helper ? 40 : 0,
  }
  if (report.masterProfile === "claude-team") return summarizeForClaudeTeam(report)
  return report
}

export function formatReadDashboard(value, format) {
  if (format === "json") {
    return `${JSON.stringify(value, null, 2)}\n`
  }
  let output = `CAPTURED: ${value.capturedAt}\n`
  for (const [name, view] of Object.entries(value.views || {})) {
    const status = view.ok === false ? `error ${view.httpStatus || "unavailable"}` : `ok ${view.httpStatus || ""}`
    output += `VIEW: ${name} ${status}\n`
    output += `${JSON.stringify(view.data ?? view, null, 2)}\n`
  }
  return output
}

export function readDashboardHelp(defaultTarget) {
  return `Usage: ./scripts/read-dashboard.mjs [options]

Options:
  --view <name[,name...]>  Read selected views. Default: all.
                           Views: ${ALL_VIEWS.join(", ")}
  --format <json|text>     Output format. Default: json.
  --helper [name|pane]     Include recent Herdr output for helper agents.
   --target <name|pane>     Agent excluded from status monitoring. Default: ${defaultTarget}.
  --help                   Show this help.

One-shot reads do not change work status or source data.`
}

export async function runReadDashboard(args, dependencies = {}) {
  const config = dependencies.config || getConfig()
  let options
  try { options = parseReadDashboardArgs(args, config.settings.orchestratorTarget) }
  catch (error) {
    return { exitCode: 2, stderr: `${error.message}\n${readDashboardHelp(config.settings.orchestratorTarget)}\n` }
  }
  if (options.help) {
    return { exitCode: 0, stdout: `${readDashboardHelp(config.settings.orchestratorTarget)}\n` }
  }
  const report = await collectDashboard(options, { ...dependencies, config })
  return { exitCode: 0, stdout: formatReadDashboard(report, options.format) }
}
