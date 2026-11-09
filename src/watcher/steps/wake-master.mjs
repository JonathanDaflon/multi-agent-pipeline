import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { roleOf } from "../../core/roles.mjs"
import { normalizeWaitingOn } from "../../core/waiting-on.mjs"
import { HELPER_WAKE_COOLDOWN_MS, MASTER_BLOCKERS, NON_HELPER_SOURCES, PROTECTED_PANE_ID } from "../constants.mjs"

const execFileAsync = promisify(execFile)

function currentBlockedChores(chores) {
  return chores.filter((chore) => chore.status === "blocked"
    && ["task-master", "user"].includes(normalizeWaitingOn(chore.waiting_on)))
    .sort((left, right) => left.slug.localeCompare(right.slug))
}

function statusEventFor(events, slug) {
  return [...events].reverse().find((event) => event.event_type === "chore_status_changed"
    && event.item_type === "chore" && event.item_id === slug && event.status === "blocked")
}

// Pure, apart from the state it is given: one notification event per blocked chore, once.
// Returns the events the cycle should append.
export function planBlockedNotifications({ chores, events, state, now }) {
  const appends = []
  const activeKeys = new Set()
  for (const chore of currentBlockedChores(chores)) {
    const statusEvent = statusEventFor(events, chore.slug)
    const reference = statusEvent?.event_id || chore.last_update || chore.created_at || "blocked"
    const key = `${chore.slug}:${chore.waiting_on}:${reference}`
    activeKeys.add(key)
    const alreadyWritten = events.some((event) => event.event_type === "notification"
      && event.source_agent === "helper-wake"
      && (event.parent_event_id || null) === (statusEvent?.event_id || null)
      && event.item_id === chore.slug && event.waiting_on === chore.waiting_on)
    if (state.notifications[key] || alreadyWritten) {
      state.notifications[key] = state.notifications[key] || now
      continue
    }
    appends.push({
      event_type: "notification",
      item_type: "chore",
      item_id: chore.slug,
      work_type: "chore",
      work_id: chore.slug,
      source_agent: "helper-wake",
      source: "helper-wake",
      parent_event_id: statusEvent?.event_id || null,
      status: "unread",
      waiting_on: chore.waiting_on,
      summary: `Chore ${chore.slug} is blocked waiting on ${chore.waiting_on}`,
    })
    state.notifications[key] = now
  }
  state.notifications = Object.fromEntries(Object.entries(state.notifications)
    .filter(([key]) => activeKeys.has(key)))
  return appends
}

function askTargetsTaskMaster(event) {
  const destinations = [event.assigned_agent, event.owner, event.agent, event.recipient, event.target, event.waiting_on]
    .filter(Boolean).map((value) => String(value).trim().toLowerCase())
  return destinations.some((value) => ["task-master", "claude-master"].includes(roleOf(value)))
}

function isHelperSource(event) {
  const source = String(event.source_agent || event.agent_name || event.agent || "").trim().toLowerCase()
  return Boolean(source) && !NON_HELPER_SOURCES.has(roleOf(source))
}

function masterEventId(event, index) {
  return event.event_id || `legacy-${index}-${event.event_type}-${event.item_id}-${event.timestamp || event.updated_at || "unknown"}`
}

function masterBlockedChores(chores) {
  return new Map(chores.filter((chore) => chore.status === "blocked" && MASTER_BLOCKERS.has(normalizeWaitingOn(chore.waiting_on)))
    .map((chore) => [chore.slug, chore]))
}

// Pure, apart from the state it is given: adds blocked-chore and ask events to the master queue.
export function queueMasterEvents(events, state, chores, { seed = false, explicitEventId = null } = {}) {
  state.masterQueue ||= {}
  state.masterPrompted ||= {}
  if (seed || !state.masterSeenEventIds) {
    state.masterSeenEventIds = Object.fromEntries(events.map((event, index) => [masterEventId(event, index), true]))
    if (explicitEventId) delete state.masterSeenEventIds[explicitEventId]
    else return
  }
  const currentlyBlocked = masterBlockedChores(chores)
  events.forEach((event, index) => {
    const eventId = masterEventId(event, index)
    const isExplicitlyNew = eventId === explicitEventId
    if (state.masterSeenEventIds[eventId] && !isExplicitlyNew) return
    state.masterSeenEventIds[eventId] = true
    if (event.source === "publish-no-notify") return
    const workType = event.work_type || event.item_type
    const workId = String(event.work_id || event.item_id || "")
    const blockedSignal = event.status === "blocked" && (
      (event.event_type === "progress" && isHelperSource(event))
      || event.event_type === "chore_status_changed"
    )
    const blockedHelper = blockedSignal && workType === "chore" && currentlyBlocked.has(workId)
    const taskMasterAsk = event.event_type === "ask" && event.item_id && askTargetsTaskMaster(event)
    if (!blockedHelper && !taskMasterAsk) return
    if (Object.hasOwn(state.masterPrompted, eventId) || Object.hasOwn(state.masterQueue, eventId)) return
    const isAsk = Boolean(taskMasterAsk)
    state.masterQueue[eventId] = {
      event_id: eventId,
      item_id: workId || String(event.item_id),
      item_type: String(event.item_type || (isAsk ? "ask" : "chore")),
      kind: isAsk ? "ask" : "blocked",
      waiting_on: event.waiting_on || null,
      timestamp: event.timestamp || event.updated_at || null,
    }
  })
}

function waitingCounts(queue, chores) {
  const currentlyBlocked = masterBlockedChores(chores)
  const blocked = new Set()
  let asks = 0
  for (const event of Object.values(queue)) {
    if (event.kind === "blocked" && currentlyBlocked.has(event.item_id)) blocked.add(event.item_id)
    else if (event.kind === "ask") asks += 1
  }
  return { blocked: blocked.size, asks, total: blocked.size + asks, blockedIds: blocked }
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`
}

// Pure, apart from pruning stale blocked entries from the queue it is given.
// Decides whether to raise a desktop notification and whether to ping the master now.
export function planMasterPing({ state, chores, agents, env, now }) {
  const counts = waitingCounts(state.masterQueue, chores)
  for (const [eventId, event] of Object.entries(state.masterQueue)) {
    if (event.kind === "blocked" && !counts.blockedIds.has(event.item_id)) delete state.masterQueue[eventId]
  }
  const notify = env.QA_DASHBOARD_WAKE_NOTIFY === "1" && counts.total > 3
    && (!state.lastDesktopNotificationAt || Number(now) - state.lastDesktopNotificationAt >= HELPER_WAKE_COOLDOWN_MS)
  const none = { notify, total: counts.total, count: counts.total, ping: null }
  if (!counts.total) return none

  const master = agents.find((agent) => (agent.name || agent.agent_name) === "claude-master")
  const paneId = master?.pane_id || master?.paneId
  const status = master?.agent_status || master?.status || "unknown"
  if (!master || (PROTECTED_PANE_ID && paneId === PROTECTED_PANE_ID) || !["idle", "done"].includes(status)) return none

  const lastPing = Number(state.lastMasterPingAt
    ?? Math.max(0, ...Object.values(state.masterLastPromptByWork || {}).map(Number)))
  if (lastPing && now - lastPing < HELPER_WAKE_COOLDOWN_MS) return none

  return {
    ...none,
    ping: {
      message: `[wake] ${plural(counts.blocked, "blocked", "blocked")}, ${plural(counts.asks, "ask")}. Run node scripts/master-boot.mjs`,
      blocked: counts.blocked,
      asks: counts.asks,
    },
  }
}

// Effect: the desktop notification (macOS only). The cycle records the time on success.
export async function notifyWaitingMaster(count) {
  if (process.platform !== "darwin") return false
  const text = `There are ${count} new items waiting for the master.`
  await execFileAsync("osascript", ["-e", `display notification ${JSON.stringify(text)} with title "qa-dashboard"`], {
    encoding: "utf8", timeout: 5_000, maxBuffer: 64 * 1024,
  })
  return true
}
