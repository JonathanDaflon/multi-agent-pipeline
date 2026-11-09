import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { join, resolve } from "node:path"
import { configuredMasterNames, buildMasterBootSnapshot, unansweredAsks } from "./master-boot.mjs"
import { readChoreRecords, readProgressEvents } from "./progress-board.mjs"
import { getConfig } from "./core/config.mjs"

export const MASTER_HANDOFF_MAX_CHARS = 5_500
const RECENT_EVENT_WINDOW = 200
const TWO_HOURS_MS = 2 * 60 * 60 * 1000

function eventTime(event) {
  const value = event.timestamp || event.updated_at || event.occurred_at
  const parsed = Date.parse(value || "")
  return Number.isFinite(parsed) ? parsed : null
}

export function recentMasterChores(events, masterNames, { now = new Date() } = {}) {
  const cutoff = new Date(now).getTime() - TWO_HOURS_MS
  const latest = new Map()
  for (const event of events.slice(-RECENT_EVENT_WINDOW)) {
    if (!new Set(["chore_status_changed", "work_assigned", "helper_started"]).has(event.event_type)) continue
    const type = event.item_type || event.work_type
    if (type && type !== "chore") continue
    const id = String(event.item_id || event.work_id || "")
    const actor = event.agent || event.source_agent || event.agent_name || event.assigned_agent
    const timestamp = eventTime(event)
    if (!id || !actor || !masterNames.has(actor) || timestamp == null || timestamp < cutoff) continue
    const status = event.status || (event.event_type === "helper_started" ? "in_progress" : "assigned")
    latest.set(id, { slug: id, status })
  }
  return [...latest.values()].sort((left, right) => left.slug.localeCompare(right.slug))
}

export async function buildMasterHandoff({
  repoRoot,
  agents = [],
  watcherStatus = {},
  watcherBoot = null,
  layers = null,
  masterProfile = getConfig({ root: repoRoot || process.cwd() }).settings.masterProfile,
  now = new Date(),
  chores: choresInput,
  events: eventsInput,
} = {}) {
  const root = resolve(repoRoot || process.cwd())
  const [chores, events, masterNames] = await Promise.all([
    choresInput || readChoreRecords(join(root, "chores", "wip")),
    eventsInput || readProgressEvents(join(root, "chores", "events.jsonl")),
    configuredMasterNames(root),
  ])
  const recentEvents = events.slice(-RECENT_EVENT_WINDOW)
  const boot = await buildMasterBootSnapshot({
    repoRoot: root,
    agents,
    watcherStatus,
    watcherBoot,
    layers,
    masterProfile,
    chores,
    events: recentEvents,
  })
  const profileSafe = masterProfile === "claude-team"
  const result = profileSafe
    ? { ...boot, recent_master_chore_count: recentMasterChores(recentEvents, masterNames, { now }).length }
    : {
        ...boot,
        recent_master_chores: recentMasterChores(recentEvents, masterNames, { now }),
        unanswered_asks: unansweredAsks(events, masterNames),
      }
  return { generated_at: new Date(now).toISOString(), profile: masterProfile, ...result }
}

function jsonBlock(value) {
  return `# Master handoff\n\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`
}

export function formatMasterHandoff(snapshot, maxChars = MASTER_HANDOFF_MAX_CHARS) {
  const bounded = structuredClone(snapshot)
  let output = jsonBlock(bounded)
  for (let reasonLength = 110; output.length > maxChars && reasonLength >= 0; reasonLength -= 10) {
    for (const item of bounded.blocked || []) item.reason = String(item.reason || "").slice(0, reasonLength)
    output = jsonBlock(bounded)
  }
  while (output.length > maxChars) {
    const recent = bounded.recent_master_chores || []
    const asks = bounded.unanswered_asks || []
    if (recent.length >= asks.length && recent.length) {
      recent.pop()
      bounded.recent_master_chores_omitted = (bounded.recent_master_chores_omitted || 0) + 1
    } else if (asks.length) {
      asks.pop()
      bounded.unanswered_asks_omitted = (bounded.unanswered_asks_omitted || 0) + 1
    } else {
      throw new Error(`master handoff exceeds its ${maxChars}-character limit`)
    }
    output = jsonBlock(bounded)
  }
  return output
}

export async function writeMasterHandoff({
  repoRoot,
  stateDir = getConfig({ root: repoRoot || process.cwd() }).settings.stateDir,
  fileName = "master-handoff.md",
  run = buildMasterHandoff,
  ...options
} = {}) {
  if (!/^[a-z0-9][a-z0-9-]*\.md$/.test(fileName)) throw new Error("invalid master handoff file name")
  const directory = resolve(stateDir)
  const path = join(directory, fileName)
  const snapshot = await run({ repoRoot, ...options })
  const content = formatMasterHandoff(snapshot)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}-${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 })
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  return { path, bytes: Buffer.byteLength(content), characters: content.length, profile: snapshot.profile }
}

export async function readMasterHandoff(path) {
  return readFile(path, "utf8")
}
