import { roleOf } from "./core/roles.mjs"
import { normalizeWaitingOn } from "./core/waiting-on.mjs"
import { readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { openWork } from "./open-work.mjs"
import { agentState } from "./agent-state.mjs"
import { readEvents } from "./core/event-log.mjs"
import { taskBoardStage } from "./task-stages.mjs"
import { parseChoreRecord, readChoreRecords } from "./core/chore-record.mjs"
import { CHORE_STATE_COLOR, CHORE_STATE_GROUP, CHORE_STATE_LABEL, CHORE_STATUSES, CHORE_TONE_COLOR, CHORE_TRANSITIONS } from "./core/chore-states.mjs"

export { parseChoreRecord, readChoreRecords }

const GITHUB_PR_URL = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+\/?$/

// The event log is read by the one parser in core/event-log.mjs.
export function readProgressEvents(eventPath) {
  return readEvents(eventPath)
}

function latestEvent(events) {
  return [...events].sort((left, right) =>
    Date.parse(right.occurred_at || right.updated_at || "") - Date.parse(left.occurred_at || left.updated_at || "")
  )[0]
}

function newestTimestamp(...values) {
  return values.filter(Boolean).sort((left, right) => Date.parse(right) - Date.parse(left))[0] || null
}

function progressByItem(events) {
  const grouped = new Map()
  for (const event of events) {
    if (event.event_type !== "progress" || !event.item_type || !event.item_id) continue
    const key = `${event.item_type}:${event.item_id}`
    grouped.set(key, [...(grouped.get(key) || []), event])
  }
  return new Map([...grouped].map(([key, values]) => [key, latestEvent(values)]))
}

function progressText(event) {
  return event?.progress || event?.summary || event?.detail || null
}

function workKey(event) {
  return `${event.work_type || event.item_type}:${event.work_id || event.item_id}`
}

// Open assignments as a list. Chore records decide whether a chore is open;
// see src/open-work.mjs.
export function openWorkAssignments(events = [], chores = []) {
  return [...openWork({ events, chores }).values()]
}

function latestWorkEvent(events, type, id, acceptedTypes) {
  return latestEvent(events.filter((event) => workKey(event) === `${type}:${id}` && acceptedTypes.includes(event.event_type)))
}

export function isDismissibleStatus(status) {
  return new Set(["done", "complete", "completed", "closed", "cancelled", "canceled"])
    .has(String(status || "").toLowerCase().replace(/[^a-z]/g, "")) || taskBoardStage(status) === "merge_ready"
}

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/

// Read only the stage from task.yaml. Do not expose the rest of the task folder.
export async function readTaskFolderStage(repoRoot, taskId) {
  const id = String(taskId || "")
  if (!TASK_ID.test(id)) return null
  let text
  try { text = await readFile(join(repoRoot, "tasks", id, "task.yaml"), "utf8") }
  catch (error) { if (error.code === "ENOENT") return null; throw error }
  const match = text.match(/^status:\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/m)
  return taskBoardStage(match?.[1] ?? match?.[2] ?? match?.[3])
}

// Queue order: the latest drag-and-drop queue event wins. Without one, an
// unconsumed priority override goes first, then FIFO by created_at and slug.
export function orderChores(chores = [], events = []) {
  const slugOf = (chore) => chore.slug || basename(chore.id || "unknown")
  const queueEvent = latestEvent(events.filter((event) => event.event_type === "queue_reordered" && Array.isArray(event.queue_order)))
  if (queueEvent) {
    const order = new Map(queueEvent.queue_order.map((slug, index) => [slug, index]))
    const rank = (slug) => order.has(slug) ? order.get(slug) : Number.MAX_SAFE_INTEGER
    return [...chores].sort((left, right) => rank(slugOf(left)) - rank(slugOf(right)) || slugOf(left).localeCompare(slugOf(right)))
  }
  const consumedOverrides = new Set(events
    .filter((event) => event.event_type === "chore_status_changed" && event.from_status === "queued"
      && ["assigned", "in_progress"].includes(event.status))
    .map((event) => event.item_id))
  const override = (chore) => Boolean(chore.priority_override) && !consumedOverrides.has(slugOf(chore))
  return [...chores].sort((left, right) => {
    if (override(left) !== override(right)) return override(left) ? -1 : 1
    return String(left.created_at || "").localeCompare(String(right.created_at || ""))
      || slugOf(left).localeCompare(slugOf(right))
  })
}

export function buildProgressPayload({ workday = {}, chores = [], events = [], agents = [], taskStages = {}, agentError, generatedAt = new Date().toISOString() } = {}) {
  const latestProgress = progressByItem(events)
  const pullRequestsByTask = new Map()
  for (const event of events) {
    if (event.event_type !== "pr_opened" || event.item_type !== "task" || !GITHUB_PR_URL.test(String(event.pr_url || ""))) continue
    const id = String(event.task_id || event.item_id || "")
    if (!id) continue
    const pullRequests = pullRequestsByTask.get(id) || []
    const linked = {
      url: event.pr_url,
      title: event.title || event.pr_url,
      state: event.state || event.status || "draft",
      base_branch: event.base_branch || null,
      head_branch: event.head_branch || null,
      timestamp: event.timestamp || event.updated_at || null,
    }
    const existing = pullRequests.findIndex((pr) => pr.url === linked.url)
    if (existing < 0) pullRequests.push(linked)
    else pullRequests[existing] = linked
    pullRequestsByTask.set(id, pullRequests)
  }
  const openAssignmentsByAgent = new Map()
  const openAssignmentsByPane = new Map()
  for (const assignment of openWorkAssignments(events, chores)) {
    if (assignment.assigned_agent) {
      const current = openAssignmentsByAgent.get(assignment.assigned_agent)
      if (!current || assignment.index > current.index) openAssignmentsByAgent.set(assignment.assigned_agent, assignment)
    }
    if (assignment.pane_id) {
      const current = openAssignmentsByPane.get(assignment.pane_id)
      if (!current || assignment.index > current.index) openAssignmentsByPane.set(assignment.pane_id, assignment)
    }
  }
  const acknowledgedItems = new Set(events
    .filter((event) => event.event_type === "user_acknowledged" && event.source_agent === "user")
    .map((event) => `${event.work_type || event.item_type}:${event.work_id || event.item_id}`))
  const isAcknowledged = (type, id) => acknowledgedItems.has(`${type}:${id}`)
  const taskMap = new Map()
  for (const event of events.filter((item) => item.event_type === "progress"
    && (item.work_type || item.item_type) === "task")) {
    const id = String(event.work_id || event.item_id)
    if (latestProgress.get(`task:${id}`) !== event) continue
    const taskAssignment = latestWorkEvent(events, "task", id, ["work_assigned"])
    // A queued task has no helper yet: the task master assigns one after the wake.
    const queuedUnassigned = !taskAssignment?.assigned_agent && taskBoardStage(event.status) === "queued"
    if (!queuedUnassigned
      && (!new Set(["@task", "agent-work-link"]).has(taskAssignment?.source) || !taskAssignment.assigned_agent)) continue
    const stage = taskStages[id] || taskBoardStage(event.status)
    if (taskMap.has(id) || isAcknowledged("task", id) || !stage) continue
    const owner = event.owner || null
    const agent = taskAssignment?.assigned_agent || null
    taskMap.set(id, {
      id: `task:${id}`,
      type: "task",
      source: event.source || "Work event",
      title: event.title || taskAssignment?.title || taskAssignment?.summary || `Task ${id}`,
      status: stage,
      owner,
      agent,
      last_update: event.timestamp || event.updated_at || null,
      progress: event.summary || null,
      priority_override: false,
      requires_ack: stage === "merge_ready",
    })
  }
  for (const assignment of events.filter((event) => event.event_type === "work_assigned"
    && (event.work_type || event.item_type) === "task" && ["@task", "agent-work-link"].includes(event.source))) {
    const id = String(assignment.work_id || assignment.item_id)
    const latestAssignment = latestWorkEvent(events, "task", id, ["work_assigned"])
    if (latestAssignment?.event_id !== assignment.event_id || taskMap.has(id) || !assignment.assigned_agent) continue
    const statusEvent = latestWorkEvent(events, "task", id, ["progress", "work_assigned"])
    const progress = latestProgress.get(`task:${id}`)
    const stage = taskStages[id] || taskBoardStage(progress?.status)
      || taskBoardStage(statusEvent?.status)
    const status = stage || "working"
    if (isDismissibleStatus(status) && isAcknowledged("task", id)) continue
    taskMap.set(id, {
      id: `task:${id}`,
      type: "task",
      source: "Linked work",
      title: assignment.title || assignment.summary || `Task ${id}`,
      status,
      owner: assignment.owner || progress?.owner || null,
      agent: assignment.assigned_agent,
      last_update: statusEvent?.timestamp || statusEvent?.updated_at || assignment.timestamp || null,
      progress: progressText(progress) || statusEvent?.summary || assignment.summary || null,
      priority_override: false,
      requires_ack: stage === "merge_ready",
    })
  }
  for (const [id, pullRequests] of pullRequestsByTask) {
    const existing = taskMap.get(id)
    if (existing) {
      existing.pull_requests = pullRequests
      continue
    }
    const assignment = latestWorkEvent(events, "task", id, ["work_assigned"])
    const statusEvent = latestWorkEvent(events, "task", id, ["progress", "work_assigned"])
    const status = taskStages[id] || taskBoardStage(statusEvent?.status) || "working"
    taskMap.set(id, {
      id: `task:${id}`,
      type: "task",
      source: "Linked PR",
      title: pullRequests.at(-1)?.title || `Task ${id}`,
      status,
      owner: assignment?.owner || null,
      agent: assignment?.assigned_agent || null,
      last_update: newestTimestamp(statusEvent?.timestamp, pullRequests.at(-1)?.timestamp),
      progress: statusEvent?.summary || null,
      priority_override: false,
      requires_ack: false,
      pull_requests: pullRequests,
    })
  }
  const tasks = [...taskMap.values()]

  const asks = events
    .filter((event) => event.event_type === "ask" && event.item_id)
    .reduce((items, event) => {
      const progress = latestProgress.get(`ask:${event.item_id}`)
      const assignmentEvent = latestWorkEvent(events, "ask", event.item_id, ["work_assigned"])
      const owner = event.owner || progress?.owner || assignmentEvent?.owner || null
      const agent = event.agent || event.assigned_agent || progress?.agent || progress?.assigned_agent || assignmentEvent?.assigned_agent || null
      const status = progress?.status || assignmentEvent?.status || event.status || "open"
      if (isDismissibleStatus(status) && isAcknowledged("ask", event.item_id)) return items
      const item = {
        id: `ask:${event.item_id}`,
        type: "ask",
        source: event.source || "Ask",
        title: event.title || "Untitled ask",
        status,
        owner,
        agent,
        last_update: newestTimestamp(event.updated_at, event.timestamp, progress?.updated_at),
        progress: progressText(progress),
        priority_override: false,
        requires_ack: isDismissibleStatus(status),
      }
      const existing = items.findIndex((candidate) => candidate.id === item.id)
      if (existing < 0) items.push(item)
      else if (Date.parse(item.last_update || "") >= Date.parse(items[existing].last_update || "")) items[existing] = item
      return items
    }, [])
  for (const assignment of events.filter((event) => event.event_type === "work_assigned"
    && (event.work_type || event.item_type) === "ask" && event.source === "agent-work-link")) {
    const id = String(assignment.work_id || assignment.item_id)
    if (asks.some((item) => item.id === `ask:${id}`)) continue
    if (isDismissibleStatus(assignment.status) && isAcknowledged("ask", id)) continue
    asks.push({
      id: `ask:${id}`,
      type: "ask",
      source: "Linked work",
      title: assignment.title || assignment.summary || `Ask ${id}`,
      status: assignment.status || "assigned",
      owner: assignment.owner || null,
      agent: assignment.assigned_agent || null,
      last_update: assignment.timestamp || assignment.updated_at || null,
      progress: assignment.summary || null,
      priority_override: false,
      requires_ack: isDismissibleStatus(assignment.status),
    })
  }

  const choreItems = chores.map((chore) => {
    const slug = chore.slug || basename(chore.id || "unknown")
    const progress = latestProgress.get(`chore:${slug}`)
    const statusEvent = latestEvent(events.filter((event) =>
      event.event_type === "chore_status_changed" && event.item_id === slug
    ))
    const helperEvent = latestEvent(events.filter((event) =>
      event.event_type === "helper_started" && event.item_id === slug
    ))
    const assignmentEvent = latestEvent(events.filter((event) =>
      event.event_type === "work_assigned" && workKey(event) === `chore:${slug}`
    ))
    const lastUpdate = newestTimestamp(chore.last_update, statusEvent?.updated_at, progress?.updated_at, helperEvent?.updated_at)
    const owner = chore.owner || assignmentEvent?.owner || null
    const agent = progress?.agent || statusEvent?.agent || assignmentEvent?.assigned_agent || helperEvent?.agent_name || chore.agent || null
    return {
      id: `chore:${slug}`,
      type: "chore",
      source: "Chore",
      title: chore.title || slug,
      status: chore.status || "unknown",
      owner,
      agent,
      last_update: lastUpdate,
      progress: progressText(progress),
      priority_override: Boolean(chore.priority_override),
      worktree: chore.worktree || null,
      requires_ack: isDismissibleStatus(chore.status),
    }
  }).filter((item) => !item.requires_ack || !isAcknowledged("chore", item.id.slice("chore:".length)))

  const errors = []
  if (workday.error) errors.push(String(workday.error))
  if (agentError) errors.push(String(agentError))
  const order = new Map(orderChores(chores, events).map((chore, index) => [chore.slug, index]))
  choreItems.sort((left, right) => order.get(left.id.slice("chore:".length)) - order.get(right.id.slice("chore:".length)))

  const agentItems = (agents || []).map((agent) => {
    const pane = agent.pane_id || agent.paneId || null
    const name = agent.name || agent.agent_name || (pane ? `pane ${pane}` : "unknown agent")
    const statusEvent = latestEvent(events.filter((event) =>
      event.event_type === "agent_status_changed" && event.pane_id === pane
    ))
    const helperEvent = latestEvent(events.filter((event) =>
      event.event_type === "helper_started" && (event.pane_id === pane || event.agent_name === name)
    ))
    const profileEvent = latestEvent(events.filter((event) =>
      event.event_type === "agent_profile_recorded" && event.pane_id === pane
    ))
    const assignedWork = openAssignmentsByAgent.get(name) || openAssignmentsByPane.get(pane)
    const liveHerdrStatus = agent.herdr_status || agent.agent_status || agent.status
    const herdrStatus = liveHerdrStatus || statusEvent?.herdr_status || statusEvent?.status || "unknown"
    return {
      id: `agent:${pane || name}`,
      name,
      pane,
      runtime: agent.agent || agent.kind || null,
      profile: agent.profile || statusEvent?.profile || profileEvent?.profile || helperEvent?.profile || null,
      model: agent.model || agent.model_id || statusEvent?.model || helperEvent?.model || null,
      agent_state: agent.agent_state || (liveHerdrStatus
        ? agentState(liveHerdrStatus)
        : statusEvent?.agent_state || agentState(herdrStatus)),
      herdr_status: herdrStatus,
      assigned_work_type: assignedWork?.work_type || null,
      assigned_work_id: assignedWork?.work_id || null,
      assigned_work_title: assignedWork?.title || null,
      assigned_work_key: assignedWork?.key || null,
      assigned_work_item: assignedWork?.title
        || assignedWork?.work_id
        || agent.assigned_work_item
        || agent.terminal_title_stripped
        || agent.terminal_title
        || null,
      last_update: statusEvent?.updated_at || agent.updated_at || agent.last_update || null,
    }
  }).sort((left, right) => {
    const rank = { active: 0, "waiting-for-you": 1, unknown: 2, idle: 3 }
    return (rank[left.agent_state] ?? 2) - (rank[right.agent_state] ?? 2) || left.name.localeCompare(right.name)
  })

  const blockedBySlug = new Map(chores
    .filter((chore) => chore.status === "blocked" && ["task-master", "user"].includes(normalizeWaitingOn(chore.waiting_on)))
    .map((chore) => [chore.slug, chore]))
  const notifications = events
    .filter((event) => event.event_type === "notification" && event.status === "unread")
    .filter((event) => {
      const chore = blockedBySlug.get(event.work_id || event.item_id)
      return chore && roleOf(chore.waiting_on) === roleOf(event.waiting_on)
    })
    .map((event) => ({
      event_id: event.event_id || null,
      work_id: event.work_id || event.item_id,
      work_type: event.work_type || event.item_type,
      status: event.status,
      waiting_on: event.waiting_on || null,
      summary: event.summary,
      timestamp: event.timestamp || event.updated_at || null,
    }))

  return {
    generated_at: generatedAt,
    chore_states: {
      statuses: CHORE_STATUSES,
      transitions: CHORE_TRANSITIONS,
      groups: CHORE_STATE_GROUP,
      labels: CHORE_STATE_LABEL,
      colors: CHORE_STATE_COLOR,
      tone_colors: CHORE_TONE_COLOR,
    },
    sources: {
      tasks: { status: "ok", count: tasks.length },
      agents: { status: agentError ? "unavailable" : "ok", count: agentItems.length },
      chores: { status: "ok", count: choreItems.length },
      events: { status: "ok", count: events.length },
    },
    agents: agentItems,
    items: [...tasks, ...asks, ...choreItems],
    notifications,
    events: events.map((event) => {
      const herdrStatus = event.herdr_status || event.status || null
      const previousHerdrStatus = event.previous_herdr_status || event.previous_status || event.from_status || null
      return {
        ...(event.item_type === "agent"
          ? {
            agent_state: event.agent_state || (herdrStatus ? agentState(herdrStatus) : null),
            herdr_status: herdrStatus,
            previous_agent_state: event.previous_agent_state
              || (previousHerdrStatus ? agentState(previousHerdrStatus) : null),
            previous_herdr_status: previousHerdrStatus,
          }
          : {
            from_status: event.from_status || null,
            previous_status: event.previous_status || event.from_status || null,
            status: event.status || null,
          }),
        event_id: event.event_id || null,
        work_id: event.work_id || event.item_id,
        work_type: event.work_type || event.item_type,
        source_agent: event.source_agent || null,
        event_type: event.event_type,
        item_type: event.item_type,
        item_id: event.item_id,
        waiting_on: event.waiting_on || null,
        summary: event.summary || null,
        changed_files: event.changed_files || [],
        checks: event.checks || [],
        source: event.source || null,
        timestamp: event.timestamp || event.updated_at || event.occurred_at || null,
        agent_name: event.agent_name || null,
        pane_id: event.pane_id || null,
        profile: event.profile || null,
        model: event.model || null,
        assigned_agent: event.assigned_agent || null,
        parent_event_id: event.parent_event_id || null,
        queue_order: event.queue_order || null,
      }
    }),
    errors,
  }
}

export async function readProgressBoard({ workday, workdayError, agents, agentError, repoRoot, generatedAt } = {}) {
  const [chores, events] = await Promise.all([
    readChoreRecords(join(repoRoot, "chores", "wip")),
    readProgressEvents(join(repoRoot, "chores", "events.jsonl")),
  ])
  const taskIds = new Set()
  for (const event of events) {
    if ((event.work_type || event.item_type) === "task") taskIds.add(String(event.work_id || event.item_id || ""))
  }
  const taskStages = Object.fromEntries((await Promise.all([...taskIds].map(async (id) => [
    id,
    await readTaskFolderStage(repoRoot, id),
  ]))).filter(([, stage]) => stage))
  return buildProgressPayload({
    workday: { ...(workday || {}), error: workdayError || workday?.error },
    chores,
    events,
    agents,
    taskStages,
    agentError,
    generatedAt,
  })
}
