import { roleOf } from "./core/roles.mjs"
import { join } from "node:path"
import { getConfig } from "./core/config.mjs"
import { isProtectedPane } from "./core/protected-pane.mjs"
import { readChoreRecords, readProgressEvents } from "./progress-board.mjs"
import { buildChoreViews, choreViewFor } from "./core/chore-view.mjs"
import { masterNames as seatMasterNames } from "./core/seats.mjs"

export const MASTER_BOOT_MAX_CHARS = 6_000
const MASTER_EVENT_WINDOW = 200

function choreReason(events, slug) {
  const event = [...events].reverse().find((item) =>
    (item.item_type || item.work_type) === "chore"
    && String(item.item_id || item.work_id) === slug
    && item.status === "blocked"
    && ["progress", "chore_status_changed"].includes(item.event_type))
  let reason = String(event?.summary || event?.progress || "").replace(/\s+/g, " ").trim()
  const marker = reason.toLowerCase().lastIndexOf("blocked:")
  if (marker >= 0) reason = reason.slice(marker + "blocked:".length).trim()
  return reason.slice(0, 120)
}

export async function configuredMasterNames(repoRoot, environment = getConfig({ root: repoRoot }).environment) {
  const names = new Set(["claude-master", ...seatMasterNames()])
  if (environment.QA_DASHBOARD_MASTER_AGENT_NAME) names.add(environment.QA_DASHBOARD_MASTER_AGENT_NAME)
  for (const profile of Object.values(getConfig({ root: repoRoot }).profiles.profiles)) {
    if (profile.masterAgentName) names.add(profile.masterAgentName)
  }
  return names
}

function configuredMasterAgent(repoRoot, profile) {
  return getConfig({ root: repoRoot }).profiles.profiles?.[profile]?.masterAgentName || null
}

// The observability card's view (/api/layers), reduced for the boot reply. A Claude
// Team master gets states only: no next_action text, no source counts.
export function observabilitySummary(layers, { teamSafe = false } = {}) {
  if (!layers || layers.error) return { available: false, error: layers?.error || "dashboard unreachable" }
  const sources = (layers.sources || []).map((source) => teamSafe
    ? { name: source.name, state: source.state }
    : { name: source.name, state: source.state, age_seconds: source.age_seconds ?? null, ...(source.error ? { error: source.error } : {}) })
  const layer = (value) => teamSafe
    ? { status: value?.status || "nodata" }
    : { status: value?.status || "nodata", next_action: String(value?.next_action || "").slice(0, 120) }
  const router = {
    alive: Boolean(layers.watcher?.alive),
    pending: layers.watcher?.pending ?? 0,
    ...(teamSafe ? {} : {
      deliveries_last_hour: layers.router?.deliveries_last_hour ?? 0,
      failures_last_hour: layers.router?.failures_last_hour ?? 0,
    }),
  }
  return { available: true, sources, work: layer(layers.work), task: layer(layers.task), router }
}

function statusCounts(chores) {
  const counts = {}
  for (const chore of chores) counts[chore.status] = (counts[chore.status] || 0) + 1
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)))
}

export async function buildMasterBootSnapshot({
  repoRoot,
  agents = [],
  watcherStatus = {},
  watcherBoot = null,
  layers = null,
  masterProfile = getConfig({ root: repoRoot || process.cwd() }).settings.masterProfile,
  chores: choresInput,
  events: eventsInput,
} = {}) {
  const root = String(repoRoot || process.cwd())
  const [chores, events, masterNames, masterAgentName] = await Promise.all([
    choresInput || readChoreRecords(join(root, "chores", "wip")),
    eventsInput || readProgressEvents(join(root, "chores", "events.jsonl")),
    configuredMasterNames(root),
    configuredMasterAgent(root, masterProfile),
  ])
  const recentEvents = events.slice(-MASTER_EVENT_WINDOW)
  const blocked = chores.filter((chore) => chore.status === "blocked").sort((a, b) => a.slug.localeCompare(b.slug))
  const views = buildChoreViews(recentEvents)
  const needsReview = chores.filter((chore) => chore.status === "needs_review")
    .map((chore) => ({ slug: chore.slug, submitted_by: choreViewFor(views, chore.slug).submitter }))
    .sort((a, b) => a.slug.localeCompare(b.slug))
  const reviewed = chores.filter((chore) => chore.status === "reviewed").map((chore) => chore.slug).sort()
  const changesRequested = chores.filter((chore) => chore.status === "changes_requested").map((chore) => chore.slug).sort()
  const openAsks = unansweredAsks(recentEvents, masterNames)
  const idleHelpers = agents.filter((agent) => {
    const kind = agent.agent || agent.kind
    const status = agent.agent_status || agent.status
    const name = agent.name || agent.agent_name
    return ["opencode", "claude"].includes(kind) && ["idle", "done"].includes(status)
      && !isProtectedPane(agent.pane_id) && name && !masterNames.has(name)
  }).map((agent) => agent.name || agent.agent_name).sort()
  const watcher = {
    alive: Boolean(watcherStatus.alive),
    // What boot did: running (left alone), started, restarted (stale code) or failed.
    boot: watcherBoot?.action || null,
    last_cycle_at: watcherStatus.lastCycleAt || null,
    has_error: Boolean(watcherStatus.lastError),
  }
  const snapshot = {
    profile: masterProfile,
    master_agent_name: masterAgentName,
    chores_by_status: statusCounts(chores),
    blocked: blocked.map((chore) => ({
      slug: chore.slug,
      waiting_on: chore.waiting_on || "unknown",
      reason: choreReason(events, chore.slug),
    })),
    needs_review: needsReview,
    reviewed_waiting_for_merge: reviewed,
    changes_requested: changesRequested,
    open_asks: openAsks,
    next_action: nextMasterAction(blocked, openAsks),
    idle_helpers: idleHelpers,
    watcher,
    observability: observabilitySummary(layers),
  }
  if (masterProfile === "claude-team") {
    return {
      profile: masterProfile,
      master_agent_name: masterAgentName,
      chores_by_status: snapshot.chores_by_status,
      blocked_count: blocked.length,
      needs_review_count: needsReview.length,
      reviewed_waiting_for_merge_count: reviewed.length,
      changes_requested_count: changesRequested.length,
      open_asks_count: openAsks.length,
      idle_helper_count: idleHelpers.length,
      watcher: { alive: watcher.alive, boot: watcher.boot, has_error: watcher.has_error },
      observability: observabilitySummary(layers, { teamSafe: true }),
    }
  }
  return snapshot
}

function askTargetsMaster(event, masterNames) {
  const destinations = [event.assigned_agent, event.owner, event.agent, event.recipient, event.target, event.waiting_on]
    .filter(Boolean).map((value) => String(value).trim().toLowerCase())
  return destinations.some((value) => roleOf(value) === "task-master" || [...masterNames].some((name) => name.toLowerCase() === value))
}

export function unansweredAsks(events, masterNames) {
  const asks = new Map()
  for (const event of events) {
    const type = event.work_type || event.item_type
    const id = String(event.work_id || event.item_id || "")
    if (!id || type !== "ask") continue
    if (event.event_type === "ask" && askTargetsMaster(event, masterNames)) {
      asks.set(id, { id })
    } else if (event.event_type === "work_completed"
      || event.event_type === "user_acknowledged"
      || (event.event_type === "progress" && ["done", "complete", "completed", "closed", "cancelled"].includes(String(event.status || "").toLowerCase()))) {
      asks.delete(id)
    }
  }
  return [...asks.values()].sort((left, right) => left.id.localeCompare(right.id))
}

function nextMasterAction(blocked, openAsks) {
  const blocker = blocked.find((item) => item.waiting_on === "task-master")
  if (blocker) return `answer ${blocker.slug}`
  if (openAsks.length) return `answer ${openAsks[0].id}`
  return "nothing to do"
}

export function formatMasterBootSnapshot(snapshot, maxChars = MASTER_BOOT_MAX_CHARS) {
  const bounded = structuredClone(snapshot)
  let output = JSON.stringify(bounded)
  for (let reasonLength = 110; output.length > maxChars && reasonLength >= 0; reasonLength -= 10) {
    for (const item of bounded.blocked || []) item.reason = String(item.reason || "").slice(0, reasonLength)
    output = JSON.stringify(bounded)
  }
  if (output.length > maxChars) {
    throw new Error(`master-boot summary exceeds its ${maxChars}-character output limit`)
  }
  return output
}
