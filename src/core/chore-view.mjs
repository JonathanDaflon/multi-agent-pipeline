import { roleOf, TASK_MASTER } from "./roles.mjs"

// Agents that move or block a chore without owning it (helper loop rule).
const NOT_OWNERS = new Set(["task-master", "helper-wake", "merge-queue"])
// Open-work rule: only the task master never owns a chore, and a queued status releases it.
const RELEASING_STATUSES = new Set(["queued"])

// The event's chore slug: work_assigned names its chore in work_id, the rest in item_id.
function slugOf(event) {
  return event.event_type === "work_assigned" ? (event.work_id || event.item_id) : event.item_id
}

// The name an owning event carries: its agent, else its assignee, else its helper name.
function nameOf(event) {
  return event.agent || event.assigned_agent || event.agent_name || null
}

// Helper-loop rule: the event that makes its agent the owner, or false.
function holdsForLoop(event) {
  return (event.event_type === "chore_status_changed"
      && event.agent && !NOT_OWNERS.has(roleOf(event.agent))
      && (["in_progress", "needs_review"].includes(event.status)
        || (event.status === "blocked" && ["in_progress", "changes_requested"].includes(event.from_status)))
      && event.from_status !== "needs_review")
    || (event.event_type === "work_assigned" && event.assigned_agent)
    || (event.event_type === "helper_started" && event.agent_name)
}

// Open-work rule: an owning event, which the task master never is.
function holdsForOpen(event) {
  return (event.event_type === "chore_status_changed"
      && ["in_progress", "needs_review"].includes(event.status) && event.agent
      && roleOf(event.agent) !== TASK_MASTER
      && event.from_status !== "needs_review")
    || (event.event_type === "work_assigned" && event.assigned_agent)
    || (event.event_type === "helper_started" && event.agent_name)
}

// Open-work rule: a queued status that names where the chore came from releases it.
function releasesOpen(event) {
  return event.event_type === "chore_status_changed" && RELEASING_STATUSES.has(event.status) && Boolean(event.from_status)
}

function emptyView() {
  return {
    owner: null, submitter: null, reviewer: null, round: 0, reason: null,
    title: null, worktreeMode: null, lastUpdate: null,
    openOwner: null, openOwnerIndex: -1,
  }
}

// One pass over the event log. Every per-chore fact the helper loop, open work and the master
// boot read comes from here, so no caller filters the log again.
export function buildChoreViews(events = []) {
  const views = new Map()
  events.forEach((event, index) => {
    const slug = slugOf(event)
    if (!slug) return
    const view = views.get(slug) || emptyView()
    views.set(slug, view)
    if (holdsForLoop(event)) view.owner = nameOf(event)
    if (holdsForOpen(event)) {
      view.openOwner = nameOf(event)
      view.openOwnerIndex = index
    } else if (releasesOpen(event)) {
      view.openOwner = null
    }
    if (event.event_type === "chore_status_changed" && event.item_id === slug) {
      if (event.status === "needs_review") view.submitter = event.agent || null
      if (event.status === "changes_requested") {
        view.round += 1
        view.reviewer = event.agent || null
        view.reason = String(event.summary || "").replace(/^.*?\(round \d+\): /, "") || null
      }
    }
    if (event.title) view.title = event.title
    if (event.worktree_mode) view.worktreeMode = event.worktree_mode
    const stamp = event.timestamp || event.updated_at || null
    if (stamp) view.lastUpdate = stamp
  })
  return views
}

// The view for one chore, or an empty one when the log never mentions it.
export function choreViewFor(views, slug) {
  return views.get(slug) || emptyView()
}
