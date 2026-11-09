import { unmetDependencies } from "./core/chore-record.mjs"
import { frictionRecurrence, pendingItems } from "./core/managed-work.mjs"
import { syncState } from "./core/status-map.mjs"

// Layer-scoped health views. Pure: no IO. Output carries ids, counts, states
// and ages only. It never carries request text, titles, or tracker content,
// so the Claude Team profile may read the task layer.

export const LAYER_HEALTH_MAX_CHARS = 6_000
const LIST_LIMIT = 5
const STALL_LIST_LIMIT = 6
const QUEUE_ATTENTION_MINUTES = 240
const FRICTION_WINDOW_DAYS = 7
const REVIEW_NUDGE_MINUTES = 2
const OWNER_IDLE_MINUTES = 2
const MERGE_WAIT_MINUTES = 5
const OWNER_STATUSES = new Set(["in_progress", "changes_requested", "reviewed"])
const ACTIVE_STATUSES = new Set(["in_progress", "changes_requested"])
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/

const safeId = (value) => (SAFE_ID.test(String(value ?? "")) ? String(value) : "invalid-id")
const safeWord = (value) => (/^[a-z0-9_-]{1,30}$/.test(String(value ?? "")) ? String(value) : "unknown")

function minutesSince(timestamp, nowMs) {
  const then = Date.parse(timestamp || "")
  if (!Number.isFinite(then)) return null
  return Math.max(0, Math.round((nowMs - then) / 60_000))
}

function capped(list, limit = LIST_LIMIT) {
  return { count: list.length, items: list.slice(0, limit), more: Math.max(0, list.length - limit) }
}

// Minutes a chore has been in its current status, from its latest status event.
// Null when the log has no such event, so a stall is never guessed.
function minutesInStatus(chore, events, nowMs) {
  let latest = null
  for (const event of events) {
    if (event.event_type !== "chore_status_changed" || event.item_id !== chore.slug || event.status !== chore.status) continue
    if (!latest || Date.parse(event.timestamp) > Date.parse(latest.timestamp)) latest = event
  }
  return minutesSince(latest?.timestamp, nowMs)
}

// Minutes an agent has been idle, from its latest status event. Null when the
// latest event is not idle or the log has none for that agent.
function minutesIdle(agent, events, nowMs) {
  let latest = null
  for (const event of events) {
    if (event.event_type !== "agent_status_changed" || event.agent_name !== agent.name) continue
    if (!latest || Date.parse(event.timestamp) > Date.parse(latest.timestamp)) latest = event
  }
  if (latest?.agent_state !== "idle") return null
  return minutesSince(latest.timestamp, nowMs)
}

// Idle or done reviewer that may take a review: not the submitter, not claude-team.
function reviewerFor(submitter, agents) {
  return agents
    .filter((agent) => agent.state === "idle" && agent.profile !== "claude-team" && agent.name !== submitter)
    .sort((a, b) => a.name.localeCompare(b.name))[0] || null
}

function stalledItems({ chores, events, agents, worktrees, mainHasNodeModules, nowMs }) {
  const stalled = []
  for (const chore of chores) {
    const id = safeId(chore.slug)
    const inStatus = minutesInStatus(chore, events, nowMs)
    const owner = agents.find((agent) => agent.name === chore.agent)
    // An arch review waits for arch-1 only; no chore seat is nudged for it.
    if (chore.status === "needs_review" && chore.review_tier !== "arch" && inStatus > REVIEW_NUDGE_MINUTES) {
      const reviewer = reviewerFor(chore.agent, agents)
      if (reviewer) stalled.push({ kind: "review_waiting", id, age_minutes: inStatus, agent: safeId(reviewer.name) })
    }
    if (OWNER_STATUSES.has(chore.status) && owner?.state === "idle") {
      const idle = minutesIdle(owner, events, nowMs)
      if (idle > OWNER_IDLE_MINUTES) stalled.push({ kind: "owner_idle", id, age_minutes: idle, agent: safeId(owner.name) })
    }
    if (chore.status === "reviewed" && inStatus > MERGE_WAIT_MINUTES) {
      stalled.push({ kind: "merge_waiting", id, age_minutes: inStatus, agent: chore.agent ? safeId(chore.agent) : "none" })
    }
    const worktree = worktrees.find((entry) => entry.slug === chore.slug)
    if (ACTIVE_STATUSES.has(chore.status) && worktree && !worktree.has_node_modules && mainHasNodeModules) {
      stalled.push({ kind: "worktree_no_modules", id, age_minutes: inStatus, agent: chore.agent ? safeId(chore.agent) : "none" })
    }
  }
  return stalled.sort((a, b) => (b.age_minutes ?? -1) - (a.age_minutes ?? -1) || a.id.localeCompare(b.id))
}

// One concrete line per stall. Text only: the page never runs anything.
function stalledAction(item) {
  if (item.kind === "review_waiting") return `nudge ${item.agent} (review of ${item.id} waiting ${item.age_minutes} min)`
  if (item.kind === "owner_idle") return `nudge ${item.agent} (owner of ${item.id} idle ${item.age_minutes} min)`
  if (item.kind === "merge_waiting") return `merge ${item.id} (reviewed ${item.age_minutes} min)`
  return `install node_modules in worktree ${item.id}`
}

function failedWrites(events) {
  const open = new Map()
  for (const event of events) {
    const key = `${event.task_id}\u0000${event.action}`
    if (event.event_type === "tracker_write_failed") open.set(key, { task_id: safeId(event.task_id), action: safeWord(event.action) })
    else if (event.event_type === "tracker_write_done") open.delete(key)
  }
  return [...open.values()]
}

function pendingWithAge(events, nowMs, layer) {
  const byId = new Map(events.map((event) => [event.event_id, event]))
  return pendingItems(events)
    .filter((item) => layer === "work"
      ? item.kind !== "proposal" || item.summary.layer === "work"
      : item.kind === "proposal" && item.summary.layer === "task")
    .map((item) => {
      const event = byId.get(item.event_id)
      return { id: safeId(item.id), kind: safeWord(item.kind), age_minutes: minutesSince(event?.timestamp || event?.updated_at, nowMs) }
    })
}

function workHealth({ events, taskFolders, statusMap, nowMs }) {
  const unprepared = taskFolders.filter((task) => task.has_contract === false).map((task) => safeId(task.task_id)).sort()
  const sync = { in_sync: 0, lagging: 0, diverged: 0, unmapped: 0 }
  const diverged = []
  for (const task of taskFolders) {
    const state = syncState(task.status, task.tracker_status ?? null, statusMap)
    sync[state] += 1
    if (state === "diverged") diverged.push(safeId(task.task_id))
  }
  const pending = pendingWithAge(events, nowMs, "work")
  const failed = failedWrites(events)
  const attention = unprepared.length || pending.length || sync.diverged || failed.length
  let next = "none: layer is healthy"
  if (failed.length) next = `retry failed tracker write for ${failed[0].task_id}`
  else if (sync.diverged) next = `review diverged status for ${diverged[0]}`
  else if (pending.length) next = `answer pending item ${pending[0].id}`
  else if (unprepared.length) next = `prepare contract for ${unprepared[0]}`
  return {
    layer: "work",
    status: attention ? "attention" : "ok",
    unprepared_tasks: capped(unprepared),
    pending_items: { ...capped(pending), oldest_age_minutes: Math.max(-1, ...pending.map((item) => item.age_minutes ?? -1)) },
    sync,
    diverged_tasks: capped(diverged.sort()),
    failed_tracker_writes: capped(failed),
    next_action: next,
  }
}

function taskHealth({ chores, events, agents, worktrees, mainHasNodeModules, nowMs }) {
  const queued = chores.filter((chore) => chore.status === "queued")
  // Queued chores held back by an open dependency. Ids only: no request text.
  const waitingDependencies = queued
    .filter((chore) => unmetDependencies(chore, chores).length)
    .map((chore) => ({ id: safeId(chore.slug), waiting_on: unmetDependencies(chore, chores).map(safeId).join(" ") }))
    .sort((a, b) => a.id.localeCompare(b.id))
  const ages = queued.map((chore) => minutesSince(chore.created_at, nowMs)).filter((age) => age !== null)
  const queueAge = ages.length ? Math.max(...ages) : null
  const blocked = chores.filter((chore) => chore.status === "blocked")
    .map((chore) => ({ id: safeId(chore.slug), waiting_on: safeWord(chore.waiting_on) }))
    .sort((a, b) => a.id.localeCompare(b.id))
  const helpers = agents.filter((agent) => ["idle", "unknown"].includes(agent.state))
    .map((agent) => ({ name: safeId(agent.name), state: agent.state }))
    .sort((a, b) => a.name.localeCompare(b.name))
  const ids = (status, tier = "normal") => chores.filter((chore) => chore.status === status
    && (tier === "arch" ? chore.review_tier === "arch" : chore.review_tier !== "arch"))
    .map((chore) => safeId(chore.slug)).sort()
  const cutoff = nowMs - FRICTION_WINDOW_DAYS * 86_400_000
  const taskFriction = events.filter((event) => event.event_type === "friction" && event.layer === "task")
  const recent = taskFriction.filter((event) => Date.parse(event.timestamp || event.updated_at || "") >= cutoff)
  const byClass = {}
  for (const event of recent) byClass[safeWord(event.class)] = (byClass[safeWord(event.class)] || 0) + 1
  const recurring = frictionRecurrence(taskFriction).filter((entry) => entry.autoHigh).slice(0, 3)
    .map((entry) => ({ recurrence_key: safeId(entry.recurrence_key), count: entry.count }))
  const proposals = pendingWithAge(events, nowMs, "task").length
  const waitingReview = ids("needs_review")
  const waitingMerge = ids("reviewed")
  const unknownHelpers = helpers.filter((helper) => helper.state === "unknown")
  const stalled = stalledItems({ chores, events, agents, worktrees, mainHasNodeModules, nowMs })
  const waitingArchReview = ids("needs_review", "arch")
  const waitingArchMerge = ids("reviewed", "arch")
  const attention = stalled.length || blocked.length || unknownHelpers.length || waitingReview.length || waitingMerge.length
    || waitingArchReview.length || waitingArchMerge.length
    || recurring.length || (queueAge !== null && queueAge >= QUEUE_ATTENTION_MINUTES)
  let next = "none: layer is healthy"
  if (stalled.length) next = stalledAction(stalled[0])
  else if (blocked.length) next = `unblock ${blocked[0].id} (waiting on ${blocked[0].waiting_on})`
  else if (waitingArchReview.length) next = `wait for arch review ${waitingArchReview[0]}`
  else if (waitingArchMerge.length) next = `wait for arch merge ${waitingArchMerge[0]}`
  else if (waitingReview.length) next = `review ${waitingReview[0]}`
  else if (waitingMerge.length) next = `merge ${waitingMerge[0]}`
  else if (unknownHelpers.length) next = `check helper ${unknownHelpers[0].name} (state unknown)`
  else if (queued.length && helpers.some((helper) => helper.state === "idle")) next = "dispatch the oldest queued chore to an idle helper"
  else if (recurring.length) next = `propose a fix for recurring friction ${recurring[0].recurrence_key}`
  else if (queueAge !== null && queueAge >= QUEUE_ATTENTION_MINUTES) next = "start a helper for the oldest queued chore"
  return {
    layer: "task",
    status: attention ? "attention" : "ok",
    stalled: capped(stalled, STALL_LIST_LIMIT),
    queue: { queued: queued.length, oldest_age_minutes: queueAge },
    waiting_dependencies: capped(waitingDependencies),
    blocked: capped(blocked),
    helpers_idle_or_unknown: capped(helpers),
    waiting_review: capped(waitingReview),
    waiting_merge: capped(waitingMerge),
    waiting_arch_review: capped(waitingArchReview),
    waiting_arch_merge: capped(waitingArchMerge),
    friction: { window_days: FRICTION_WINDOW_DAYS, recent_by_class: Object.fromEntries(Object.entries(byClass).sort()), recurring },
    open_proposals: proposals,
    next_action: next,
  }
}

export function layerHealth(layer, world = {}) {
  const nowMs = new Date(world.now ?? Date.now()).getTime()
  const input = {
    chores: world.chores || [],
    events: world.events || [],
    taskFolders: world.taskFolders || [],
    agents: world.agents || [],
    worktrees: world.worktrees || [],
    mainHasNodeModules: Boolean(world.mainHasNodeModules),
    statusMap: world.statusMap,
    nowMs,
  }
  if (layer === "work") return workHealth(input)
  if (layer === "task") return taskHealth(input)
  throw new Error("layer must be work or task")
}

const listText = (list) => (list.count ? `${list.count}: ${list.items.map((item) => (typeof item === "string" ? item : Object.values(item).join("/"))).join(", ")}${list.more ? ` +${list.more} more` : ""}` : "0")
const stalledText = (list) => (list.count ? `${list.count}: ${list.items.map((item) => `${item.kind} ${item.id} ${item.age_minutes ?? "n/a"}m ${item.agent}`).join(", ")}${list.more ? ` +${list.more} more` : ""}` : "0")

// Compact text page. Throws if it would pass the size limit.
export function formatLayerHealth(result, maxChars = LAYER_HEALTH_MAX_CHARS) {
  const lines = [`layer: ${result.layer}`, `status: ${result.status}`]
  if (result.layer === "work") {
    lines.push(`unprepared_tasks: ${listText(result.unprepared_tasks)}`)
    lines.push(`pending_items: ${listText(result.pending_items)} (oldest ${result.pending_items.oldest_age_minutes} min)`)
    lines.push(`sync: ${Object.entries(result.sync).map(([key, value]) => `${key}=${value}`).join(" ")}`)
    lines.push(`diverged_tasks: ${listText(result.diverged_tasks)}`)
    lines.push(`failed_tracker_writes: ${listText(result.failed_tracker_writes)}`)
  } else {
    lines.push(`stalled: ${stalledText(result.stalled)}`)
    lines.push(`queue: ${result.queue.queued} queued, oldest ${result.queue.oldest_age_minutes ?? "n/a"} min`)
    lines.push(`waiting_dependencies: ${listText(result.waiting_dependencies)}`)
    lines.push(`blocked: ${listText(result.blocked)}`)
    lines.push(`helpers_idle_or_unknown: ${listText(result.helpers_idle_or_unknown)}`)
    lines.push(`waiting_review: ${listText(result.waiting_review)}`)
    lines.push(`waiting_merge: ${listText(result.waiting_merge)}`)
    lines.push(`waiting_arch_review: ${listText(result.waiting_arch_review)}`)
    lines.push(`waiting_arch_merge: ${listText(result.waiting_arch_merge)}`)
    lines.push(`friction_${result.friction.window_days}d: ${Object.entries(result.friction.recent_by_class).map(([key, value]) => `${key}=${value}`).join(" ") || "none"}`)
    lines.push(`recurring_friction: ${result.friction.recurring.map((entry) => `${entry.recurrence_key}x${entry.count}`).join(", ") || "none"}`)
    lines.push(`open_proposals: ${result.open_proposals}`)
  }
  lines.push(`next_action: ${result.next_action}`)
  const output = lines.join("\n")
  if (output.length > maxChars) throw new Error(`layer-health output exceeds its ${maxChars}-character limit`)
  return output
}
