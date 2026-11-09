import { execFile } from "node:child_process"
import { createReadStream } from "node:fs"
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { promisify } from "node:util"
import { getConfig } from "./core/config.mjs"
import { readStatuslineFile, statuslineWindows } from "./statusline-usage.mjs"

const execFileAsync = promisify(execFile)

export const OWNERS = ["claude-team", "claude-enterprise", "opencode"]
export const USAGE_MIN_INTERVAL_MS = 5 * 60_000
export const USAGE_INTERVAL_MS = 15 * 60_000
export const MANUAL_STALE_MS = 24 * 60 * 60_000
export const WARN_PERCENT = 70
export const CRITICAL_PERCENT = 90

const DAY_MS = 24 * 60 * 60_000

export function defaultStateDir() {
  return getConfig().settings.stateDir
}

export function usagePaths(stateDir = defaultStateDir()) {
  return {
    cache: join(stateDir, "usage.json"),
    manual: join(stateDir, "usage-manual.json"),
    statusline: join(stateDir, "usage-statusline.json"),
  }
}

export function defaultSources(home = getConfig().settings.home) {
  const environment = getConfig().environment
  return {
    // Each Claude owner reads only its own config dir; nothing is copied between them.
    "claude-team": { configDir: environment.QA_DASHBOARD_CLAUDE_TEAM_DIR },
    "claude-enterprise": { configDir: environment.QA_DASHBOARD_CLAUDE_ENTERPRISE_DIR },
    opencode: { dbPath: environment.QA_DASHBOARD_OPENCODE_DB },
  }
}

export function startOfLocalDay(now) {
  const date = new Date(now)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

export function usageLevel(percent) {
  if (!Number.isFinite(percent)) return "nodata"
  if (percent >= CRITICAL_PERCENT) return "critical"
  if (percent >= WARN_PERCENT) return "warn"
  return "ok"
}

function timeOf(value) {
  const time = typeof value === "number" ? value : Date.parse(value)
  return Number.isFinite(time) ? time : null
}

/**
 * Sum token counts from Claude Code transcripts. Only the timestamp, request id
 * and message.usage numbers are read from each line; message text is never kept.
 */
export async function readClaudeTokens(configDir, { now = Date.now() } = {}) {
  const projectsDir = join(configDir, "projects")
  const weekStart = now - 7 * DAY_MS
  const dayStart = startOfLocalDay(now)
  let projects
  try {
    projects = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return null
  }
  const files = []
  for (const project of projects) {
    if (!project.isDirectory()) continue
    let entries = []
    try { entries = await readdir(join(projectsDir, project.name), { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue
      const path = join(projectsDir, project.name, entry.name)
      try {
        if ((await stat(path)).mtimeMs >= weekStart) files.push(path)
      } catch {}
    }
  }
  const seen = new Map()
  for (const path of files) {
    const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity })
    try {
      for await (const line of lines) {
        if (!line.includes('"input_tokens"')) continue
        let entry
        try { entry = JSON.parse(line) } catch { continue }
        const usage = entry?.message?.usage
        const at = timeOf(entry?.timestamp)
        if (!usage || at == null || at < weekStart) continue
        const tokens = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]
          .reduce((sum, key) => sum + (Number.isFinite(usage[key]) ? usage[key] : 0), 0)
        // A streamed reply is logged more than once; keep one row per request.
        const key = entry.requestId || entry.message?.id || `${path}:${entry.uuid || at}`
        seen.set(key, { at, tokens })
      }
    } catch {}
  }
  let today = 0
  let week = 0
  for (const { at, tokens } of seen.values()) {
    week += tokens
    if (at >= dayStart) today += tokens
  }
  return { todayTokens: today, weekTokens: week }
}

export async function readOpenCodeCost(dbPath, { now = Date.now(), run = execFileAsync } = {}) {
  try { await stat(dbPath) } catch { return null }
  const weekStart = now - 7 * DAY_MS
  const dayStart = startOfLocalDay(now)
  // Only cost, token and time columns are selected; message JSON is not read back.
  const sql = `select
    coalesce(sum(case when time_created >= ${dayStart} then json_extract(data,'$.cost') end),0),
    coalesce(sum(json_extract(data,'$.cost')),0),
    coalesce(sum(case when time_created >= ${dayStart} then coalesce(json_extract(data,'$.tokens.input'),0)+coalesce(json_extract(data,'$.tokens.output'),0) end),0),
    coalesce(sum(coalesce(json_extract(data,'$.tokens.input'),0)+coalesce(json_extract(data,'$.tokens.output'),0)),0)
    from message where time_created >= ${weekStart} and json_extract(data,'$.cost') is not null`
  try {
    const { stdout } = await run("sqlite3", ["-readonly", "-separator", "|", dbPath, sql], { timeout: 15_000 })
    const [todayCost, weekCost, todayTokens, weekTokens] = stdout.trim().split("|").map(Number)
    if (![todayCost, weekCost, todayTokens, weekTokens].every(Number.isFinite)) return null
    return { todayCost, weekCost, todayTokens, weekTokens }
  } catch {
    return null
  }
}

/** Manual limit file: { "<owner>": { windows: [{label, percent, resets_at}], spent, cap, currency, updated_at } } */
export async function readManualLimits(path) {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function normalizeLimit(entry, { now = Date.now() } = {}) {
  if (!entry || typeof entry !== "object") return null
  const windows = (Array.isArray(entry.windows) ? entry.windows : [])
    .map((window) => ({
      label: String(window?.label || "").slice(0, 40),
      percent: Number.isFinite(Number(window?.percent)) ? Number(window.percent) : null,
      resets_at: window?.resets_at ? String(window.resets_at).slice(0, 40) : null,
    }))
    .filter((window) => window.label && window.percent != null)
  const spent = Number.isFinite(Number(entry.spent)) ? Number(entry.spent) : null
  const cap = Number.isFinite(Number(entry.cap)) && Number(entry.cap) > 0 ? Number(entry.cap) : null
  let percent = Number.isFinite(Number(entry.percent)) ? Number(entry.percent) : null
  if (percent == null && spent != null && cap != null) percent = Math.round((spent / cap) * 100)
  if (percent == null && windows.length) percent = Math.max(...windows.map((window) => window.percent))
  if (percent == null) return null
  const updatedAt = timeOf(entry.updated_at)
  const stale = updatedAt == null || now - updatedAt > MANUAL_STALE_MS
  return {
    percent,
    level: stale ? "nodata" : usageLevel(percent),
    stale,
    windows,
    spent,
    cap,
    currency: entry.currency ? String(entry.currency).slice(0, 4) : "USD",
    resets_at: entry.resets_at ? String(entry.resets_at).slice(0, 40) : null,
    updated_at: updatedAt == null ? null : new Date(updatedAt).toISOString(),
  }
}

// The share of a limit still left, from the share used. Clamped, so an over-limit reading is 0%.
export function remainingPercent(usedPercent) {
  if (!Number.isFinite(usedPercent)) return null
  return Math.round(Math.min(100, Math.max(0, 100 - usedPercent)))
}

/** Short pill text for one owner: the share left of its limit, or an explicit limit-not-set state. */
export function pillText(owner) {
  const { limit, local } = owner
  if (limit) {
    const left = remainingPercent(limit.percent)
    const suffix = limit.stale ? " (old)" : ""
    if (limit.spent != null && limit.cap != null) {
      return `${left}% left · $${Math.round(limit.spent)}/$${Math.round(limit.cap)}${suffix}`
    }
    return `${left}% left${suffix}`
  }
  // A Claude owner without a limit always says so; its cost stays in the tooltip.
  if (owner.owner !== "opencode") return "limit not set"
  if (local?.todayCost != null) return `$${local.todayCost.toFixed(2)} today`
  return "no data"
}

function compactTokens(value) {
  if (!Number.isFinite(value)) return "?"
  if (value >= 1e7) return `${Math.round(value / 1e6)}M`
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`
  if (value >= 1e3) return `${Math.round(value / 1e3)}k`
  return String(value)
}

export function pillTooltip(owner) {
  const lines = [owner.owner]
  const { limit, local } = owner
  const manualHint = owner.owner === "claude-team"
    ? 'Example manual entry: node scripts/collect-usage.mjs --set claude-team --window "Session=15@22:40" --window "Weekly=18@Sat 20:00"'
    : owner.owner === "claude-enterprise"
      ? 'Example manual entry: node scripts/collect-usage.mjs --set claude-enterprise --spent 354.77 --cap 400 --resets "Sat 31 Oct 21:00"'
      : null
  if (limit) {
    for (const window of limit.windows) {
      lines.push(`${window.label}: ${Math.round(window.percent)}%${window.resets_at ? ` (resets ${window.resets_at})` : ""}`)
    }
    if (limit.spent != null && limit.cap != null) lines.push(`Spent ${limit.spent} of ${limit.cap} ${limit.currency}`)
    if (limit.resets_at) lines.push(`Resets ${limit.resets_at}`)
    lines.push(limit.updated_at ? `Entered ${limit.updated_at}${limit.stale ? " (older than 24h, greyed out)" : ""}` : "Entry has no updated_at")
    if (limit.stale && manualHint) lines.push(`Refresh the manual entry: ${manualHint}`)
  } else if (manualHint) {
    lines.push(`Plan limit is not available locally. Manual file: ${usagePaths().manual}.`)
    lines.push(manualHint)
  }
  if (local) {
    if (local.todayCost != null) lines.push(`Cost today $${local.todayCost.toFixed(2)}, week $${local.weekCost.toFixed(2)}`)
    lines.push(`Tokens today ${compactTokens(local.todayTokens)}, week ${compactTokens(local.weekTokens)}`)
  }
  return lines.join("\n")
}

/** Local numbers for every owner; a failing source gives null, never an error. */
export async function collectLocalUsage({ sources = defaultSources(), now = Date.now(), run } = {}) {
  const [team, enterprise, opencode] = await Promise.all([
    readClaudeTokens(sources["claude-team"].configDir, { now }).catch(() => null),
    readClaudeTokens(sources["claude-enterprise"].configDir, { now }).catch(() => null),
    readOpenCodeCost(sources.opencode.dbPath, { now, run }).catch(() => null),
  ])
  return { "claude-team": team, "claude-enterprise": enterprise, opencode }
}

const OPENCODE_HINT = "OpenCode shows a local cost estimate from its database. Set a cap with collect-usage.mjs --set opencode --spent N --cap N."

/**
 * OpenCode uses a manual limit when one is set. Without it, it shows a labelled
 * local estimate when the database has real data, or nodata. Never $0.00.
 */
function opencodeOwner(entry) {
  if (entry.limit) {
    entry.state = entry.limit.level
    entry.remaining = remainingPercent(entry.limit.percent)
    entry.text = pillText(entry)
    entry.tooltip = pillTooltip(entry)
    return entry
  }
  const local = entry.local
  const hasEstimate = local?.todayCost != null && (local.todayCost > 0 || local.todayTokens > 0)
  entry.state = "nodata"
  if (hasEstimate) {
    entry.text = `est. $${local.todayCost.toFixed(2)} today`
    entry.tooltip = `${pillTooltip(entry)}\n${OPENCODE_HINT}`
  } else {
    entry.text = "opencode no data"
    entry.tooltip = OPENCODE_HINT
  }
  return entry
}

/**
 * The Claude windows come from the statusLine file while they are fresh (under 6 hours), ahead of the
 * manual entry. A stale file shows its windows greyed out as the stale state. The spend cap is never
 * in rate_limits, so spent and cap always come from the manual entry.
 */
export function limitEntry(manualEntry, statuslineEntry, { now = Date.now() } = {}) {
  const live = statuslineWindows(statuslineEntry, { now })
  if (live.state === "missing") return normalizeLimit(manualEntry, { now })
  // A fresh statusLine window replaces the manual percent; spend-based owners keep their spend percent.
  return normalizeLimit({
    ...(manualEntry && typeof manualEntry === "object" ? manualEntry : {}),
    percent: undefined,
    windows: live.windows,
    updated_at: live.state === "fresh" ? live.updated_at : null,
  }, { now })
}

/** Join cached local numbers, the statusLine windows and the manual limit file at read time. */
export function buildUsage({ local = {}, manual = {}, statusline = {}, now = Date.now(), collectedAt = null } = {}) {
  const owners = OWNERS.map((owner) => {
    const entry = {
      owner,
      local: local[owner] || null,
      limit: owner === "opencode" ? normalizeLimit(manual[owner], { now }) : limitEntry(manual[owner], statusline[owner], { now }),
      remaining: null,
    }
    if (owner === "opencode") return opencodeOwner(entry)
    entry.state = entry.limit ? entry.limit.level : "nodata"
    entry.remaining = entry.limit ? remainingPercent(entry.limit.percent) : null
    entry.text = pillText(entry)
    entry.tooltip = pillTooltip(entry)
    return entry
  })
  return { collectedAt, owners }
}

export async function writeUsageCache(path, local, { now = Date.now() } = {}) {
  await mkdir(join(path, ".."), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  const body = {
    collectedAt: new Date(now).toISOString(),
    local,
  }
  await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 })
  await rename(temp, path)
}

export async function readUsage({ stateDir = defaultStateDir(), now = Date.now() } = {}) {
  const paths = usagePaths(stateDir)
  let cache = {}
  try { cache = JSON.parse(await readFile(paths.cache, "utf8")) } catch {}
  const manual = await readManualLimits(paths.manual)
  const statusline = await readStatuslineFile(paths.statusline)
  return buildUsage({ local: cache.local || {}, manual, statusline, now, collectedAt: cache.collectedAt || null })
}

/** One refresh of the local numbers. */
export async function collectUsage({ stateDir = defaultStateDir(), sources, now = Date.now(), run } = {}) {
  const local = await collectLocalUsage({ sources, now, run })
  await writeUsageCache(usagePaths(stateDir).cache, local, { now })
  return local
}

/** Update one owner's entry in the manual file. */
export async function setManualLimit(path, owner, patch, { now = Date.now() } = {}) {
  if (!OWNERS.includes(owner)) throw new Error(`unknown owner ${owner}`)
  const manual = await readManualLimits(path)
  const current = manual[owner] && typeof manual[owner] === "object" ? manual[owner] : {}
  manual[owner] = { ...current, ...patch, updated_at: new Date(now).toISOString() }
  await mkdir(join(path, ".."), { recursive: true })
  await writeFile(path, `${JSON.stringify(manual, null, 2)}\n`, { mode: 0o600 })
  return manual[owner]
}

/**
 * Timer runner for the dashboard server: one run at a time, never faster than
 * five minutes, skipped while the machine is busy.
 */
export function createUsageRunner({ collect = collectUsage, intervalMs = USAGE_INTERVAL_MS, busy = () => false, setTimer = setInterval, clearTimer = clearInterval } = {}) {
  const interval = Math.max(intervalMs, USAGE_MIN_INTERVAL_MS)
  let running = false
  let timer = null
  async function tick() {
    if (running || busy()) return false
    running = true
    try { await collect() } catch (error) { console.error(`Usage collection failed: ${error.message}`) } finally { running = false }
    return true
  }
  return {
    interval,
    tick,
    start() {
      if (timer) return
      tick()
      timer = setTimer(tick, interval)
      timer.unref?.()
    },
    stop() {
      if (timer) clearTimer(timer)
      timer = null
    },
  }
}
