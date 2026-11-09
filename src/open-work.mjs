import { buildChoreViews, choreViewFor } from "./core/chore-view.mjs"
import { isTaskBoardDone } from "./task-stages.mjs"
import { CHORE_GROUPS } from "./core/chore-states.mjs"

// Open work: which agent holds which chore, task, or ask right now.
//
// Chore records are the source of truth for chores. A chore is open while its
// record is in an active status and an agent owns it; the events only add the
// owner, pane, and title. Tasks and asks have no chore record, so for them the
// events decide: assignments open, asks close on work_completed, and tasks
// close only at merge_ready.

const OPEN_CHORE_STATUSES = new Set(CHORE_GROUPS.open)
const CLOSED_CHORE_STATUSES = new Set(CHORE_GROUPS.closed)
// A move back to queued releases the chore: a stop, a cancel of a claim, or
// an unblock. Whoever held it no longer does.
const RELEASING_CHORE_STATUSES = new Set(CHORE_GROUPS.releasing)

export function workKey(event) {
  return `${event.work_type || event.item_type}:${event.work_id || event.item_id}`
}

// The agent working a chore: the latest agent that claimed or submitted it, or
// the agent the task master assigned it to. A reviewer sending work back does
// not take it over.
export function choreOwner(events, slug) {
  return choreViewFor(buildChoreViews(events), slug).openOwner
}

function paneFor(events, agentName) {
  const known = [...events].reverse().find((event) => event.pane_id
    && (event.agent_name === agentName || event.assigned_agent === agentName || event.source_agent === agentName))
  return known?.pane_id || null
}

function entryFromEvent(event, index) {
  const chore = event.event_type === "helper_started"
  return {
    key: chore ? `chore:${event.work_id || event.item_id}` : workKey(event),
    work_type: chore ? "chore" : event.work_type || event.item_type,
    work_id: event.work_id || event.item_id,
    assigned_agent: chore ? event.agent_name || event.assigned_agent : event.assigned_agent,
    pane_id: event.pane_id || null,
    title: event.title || null,
    event,
    index,
  }
}

// Map of work key to { key, work_type, work_id, assigned_agent, pane_id,
// title, event, index }. `index` is the position of the opening event, so the
// highest index is the latest assignment.
export function openWork({ events = [], chores = [] } = {}) {
  const open = new Map()
  for (const [index, event] of events.entries()) {
    if (event.event_type === "work_assigned" && event.assigned_agent) {
      open.set(workKey(event), entryFromEvent(event, index))
    } else if (event.event_type === "helper_started" && event.item_type === "chore") {
      const entry = entryFromEvent(event, index)
      open.set(entry.key, entry)
    } else if (event.event_type === "work_completed" && (event.work_type || event.item_type) !== "task") {
      open.delete(workKey(event))
    } else if (event.event_type === "progress" && (event.work_type || event.item_type) === "task"
      && isTaskBoardDone(event.status)) {
      open.delete(workKey(event))
    } else if (event.event_type === "chore_status_changed" && event.item_type === "chore"
      && (CLOSED_CHORE_STATUSES.has(event.status) || RELEASING_CHORE_STATUSES.has(event.status))) {
      open.delete(`chore:${event.item_id}`)
    }
  }

  const views = buildChoreViews(events)
  for (const chore of chores) {
    const key = `chore:${chore.slug}`
    if (CLOSED_CHORE_STATUSES.has(chore.status)) {
      open.delete(key)
      continue
    }
    // A queued record can still carry a pending legacy assignment
    // (work_assigned before the ack moves it to assigned); the events decide.
    if (!OPEN_CHORE_STATUSES.has(chore.status)) continue
    const view = choreViewFor(views, chore.slug)
    const owner = view.openOwner
    if (!owner) {
      open.delete(key)
      continue
    }
    const ownerIndex = view.openOwnerIndex
    const existing = open.get(key)
    open.set(key, {
      key,
      work_type: "chore",
      work_id: chore.slug,
      assigned_agent: owner,
      pane_id: (existing?.assigned_agent === owner && existing.pane_id) || paneFor(events, owner),
      title: existing?.title || chore.title || null,
      event: existing?.event || events[ownerIndex] || null,
      index: existing?.index ?? ownerIndex,
    })
  }
  return open
}

// Work keys held by one agent.
export function openWorkByAgent(open, agentName) {
  return [...open.values()].filter((work) => work.assigned_agent === agentName)
}
