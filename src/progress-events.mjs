import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { agentState } from "./agent-state.mjs"
import { appendEvent, PROGRESS_EVENT_TYPES as EVENT_TYPES, readEvents } from "./core/event-log.mjs"
import { TASK_PROGRESS_STAGES } from "./task-stages.mjs"
import { normalizeWaitingOn } from "./core/waiting-on.mjs"

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
export const EVENT_LOG_PATH = join(REPO_ROOT, "chores", "events.jsonl")

const ITEM_TYPES = new Set(["ask", "task", "chore", "agent"])
const DEFAULT_STATUSES = Object.freeze({
  ask: "open",
  progress: "in_progress",
  queue_reordered: "queued",
  helper_started: "assigned",
  work_assigned: "queued",
  delivery_sent: "sent",
  work_completed: "review",
  ack: "received",
  stop_requested: "stop_requested",
  notification: "unread",
  status_change_failed: "failed",
})
const PR_STATES = new Set(["draft", "ready", "merged"])
const GITHUB_PR_URL = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+\/?$/

function safeText(value, field, limit = 300) {
  const text = String(value || "").trim()
  if (text.length > limit) throw new Error(`${field} exceeds ${limit} characters`)
  const sensitive = [
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
    /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
    /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
    /\bsk-[A-Za-z0-9_-]{20,}\b/,
    /\bBearer\s+\S+/i,
    /\b\d{3}-\d{2}-\d{4}\b/,
    /(?<![A-Za-z0-9])(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}(?![A-Za-z0-9])/,
  ]
  if (sensitive.some((pattern) => pattern.test(text))) throw new Error(`${field} contains sensitive data`)
  return text
}

function safeList(values, field, { files = false, limit = 40 } = {}) {
  if (!Array.isArray(values)) return []
  if (values.length > limit) throw new Error(`${field} has too many entries`)
  return values.map((value) => {
    const text = safeText(value, field, 240)
    if (files && (!text || text.startsWith("/") || text.startsWith("~") || text.split(/[\\/]/).includes(".."))) {
      throw new Error(`${field} must contain repo-relative paths`)
    }
    return text
  })
}

function safeRepoPath(value, field) {
  const path = safeText(value, field, 300)
  if (!path || path.startsWith("/") || path.startsWith("~") || path.split(/[\\/]/).includes("..")) {
    throw new Error(`${field} must be a repo-relative path`)
  }
  return path
}

export async function appendProgressEvent(input, { eventPath = EVENT_LOG_PATH, now = new Date() } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("event must be an object")
  if (!EVENT_TYPES.has(input.event_type)) throw new Error("unsupported event_type")
  if (!ITEM_TYPES.has(input.item_type)) throw new Error("unsupported item_type")
  if (!String(input.item_id || "").trim()) throw new Error("item_id is required")
  if (!input.source_agent && !input.agent_name && !input.agent) throw new Error("source_agent is required")
  if (input.event_type === "pr_opened") {
    if (input.item_type !== "task") throw new Error("pr_opened requires item_type task")
    if (input.task_id && String(input.task_id) !== String(input.item_id)) throw new Error("pr_opened task_id must match item_id")
    if (!GITHUB_PR_URL.test(String(input.pr_url || ""))) throw new Error("pr_opened requires a GitHub pull request URL")
    if (!String(input.title || "").trim()) throw new Error("pr_opened requires a PR title")
    if (!String(input.base_branch || "").trim() || !String(input.head_branch || "").trim()) {
      throw new Error("pr_opened requires base_branch and head_branch")
    }
    if (!PR_STATES.has(input.state)) throw new Error("pr_opened state must be draft, ready, or merged")
    if (!String(input.opened_by || "").trim()) throw new Error("pr_opened requires opened_by")
  }
  if (input.event_type === "ask" && !String(input.title || "").trim()) throw new Error("ask title is required")
  if (input.event_type === "progress" && !String(input.summary || input.progress || "").trim()) throw new Error("progress summary is required")
  if (input.event_type === "progress" && (input.item_type === "task" || input.work_type === "task")
    && !TASK_PROGRESS_STAGES.includes(input.status)) {
    throw new Error(`task progress status must be a task stage: ${TASK_PROGRESS_STAGES.join(", ")}`)
  }
  if (input.event_type === "progress" && input.status === "blocked" && !normalizeWaitingOn(input.waiting_on)) {
    throw new Error("blocked progress requires waiting_on: task-master, user, or host")
  }
  if (input.event_type === "chore_status_changed" && input.item_type !== "chore") {
    throw new Error("chore status events must use item_type chore")
  }
  if (input.event_type === "helper_started"
    && (input.item_type !== "chore" || !input.agent_name || !input.pane_id || !input.model || !input.profile)) {
    throw new Error("helper_started requires chore, agent_name, pane_id, profile, and model")
  }
  if (input.event_type === "agent_status_changed"
    && (input.item_type !== "agent" || !input.agent_name || !input.pane_id
      || !["active", "idle", "waiting-for-you", "unknown"].includes(input.agent_state)
      || !input.herdr_status)) {
    throw new Error("agent_status_changed requires agent name, pane, agent_state, and herdr_status")
  }
  if (input.event_type === "agent_profile_recorded"
    && (input.item_type !== "agent" || !input.agent_name || !input.pane_id
      || !["opencode", "claude-team", "claude-enterprise"].includes(input.profile))) {
    throw new Error("agent_profile_recorded requires agent name, pane, and explicit profile")
  }
  if (input.event_type === "chore_status_changed" && !input.status) throw new Error("chore_status_changed requires current status")
  if (input.event_type === "work_assigned" && !input.assigned_agent) throw new Error("work_assigned requires assigned_agent")
  if (input.event_type === "work_assigned"
    && (!input.model || !input.profile || !input.worker_briefing_path || !input.chore_folder_path || !input.task_contract)) {
    throw new Error("work_assigned requires profile, model, contract, briefing, and chore paths")
  }
  if (input.event_type === "work_completed" && !String(input.summary || input.progress || "").trim()) {
    throw new Error("work_completed requires a completion summary")
  }
  if (input.event_type === "work_completed"
    && (input.item_type === "task" || input.work_type === "task")) {
    throw new Error("tasks do not use work_completed; publish progress events with task stage statuses")
  }
  if (input.event_type === "work_completed"
    && ((input.work_type || input.item_type) === "chore" ? input.status !== "review" : input.status !== "done")) {
    throw new Error("work_completed status must be review for chores and done for other work")
  }
  if (input.event_type === "delivery_sent" && input.status !== "sent") {
    throw new Error("delivery_sent status must be sent")
  }
  if (input.event_type === "ack" && !input.parent_event_id) throw new Error("ack requires parent_event_id")
  if (input.event_type === "ack" && input.status !== "received") throw new Error("ack status must be received")
  if (input.event_type === "user_acknowledged"
    && (!new Set(["task", "ask", "chore"]).has(input.item_type)
      || input.status !== "acknowledged" || input.source_agent !== "user"
      || (input.work_type && input.work_type !== input.item_type))) {
    throw new Error("user_acknowledged requires the user to acknowledge a task, ask, or chore")
  }
  if (input.event_type === "queue_reordered" && (!Array.isArray(input.queue_order) || input.queue_order.some((slug) => typeof slug !== "string"))) {
    throw new Error("queue_reordered requires a string queue_order array")
  }
  if (input.event_type === "queue_reordered" && input.queue_order.some((slug) => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug))) {
    throw new Error("queue_order must contain chore slugs")
  }

  const itemId = safeText(input.item_id, "item_id", 160)
  const workId = safeText(input.work_id || itemId, "work_id", 160)
  const workType = safeText(input.work_type || input.item_type, "work_type", 40)
  const summary = safeText(input.summary || input.progress || input.title || input.event_type, "summary", 300)
  const taskContract = input.task_contract ? safeText(input.task_contract, "task_contract", 1000) : null
  const briefingPath = input.worker_briefing_path ? safeRepoPath(input.worker_briefing_path, "worker_briefing_path") : null
  const choreFolderPath = input.chore_folder_path ? safeRepoPath(input.chore_folder_path, "chore_folder_path") : null
  const changedFiles = safeList(input.changed_files, "changed_files", { files: true })
  const checks = safeList(input.checks, "checks")
  const timestamp = input.timestamp || input.updated_at || now.toISOString()
  if (!Number.isFinite(Date.parse(timestamp))) throw new Error("timestamp must be a valid date")
  const sourceAgent = safeText(input.source_agent || input.agent_name || input.agent, "source_agent", 120)
  const isAgentEvent = input.item_type === "agent"
  const status = isAgentEvent ? undefined : safeText(input.status || (input.event_type === "pr_opened" ? input.state : null) || DEFAULT_STATUSES[input.event_type], "status", 80)
  const fromStatus = isAgentEvent ? null : input.from_status ? safeText(input.from_status, "from_status", 80) : null
  const previousStatus = isAgentEvent ? null : input.previous_status ? safeText(input.previous_status, "previous_status", 80) : fromStatus
  const title = input.title ? safeText(input.title, "title", 200) : null
  const progress = input.progress ? safeText(input.progress, "progress", 300) : null
  const owner = input.owner ? safeText(input.owner, "owner", 120) : null
  const agentName = input.agent_name ? safeText(input.agent_name, "agent_name", 64) : null
  const paneId = input.pane_id ? safeText(input.pane_id, "pane_id", 80) : null
  const profile = input.profile ? safeText(input.profile, "profile", 40) : null
  const model = input.model ? safeText(input.model, "model", 120) : null
  const state = input.agent_state ? safeText(input.agent_state, "agent_state", 40) : null
  const herdrStatus = input.herdr_status ? safeText(input.herdr_status, "herdr_status", 80) : null
  const fromAgentState = input.from_agent_state ? safeText(input.from_agent_state, "from_agent_state", 40) : null
  const previousAgentState = input.previous_agent_state ? safeText(input.previous_agent_state, "previous_agent_state", 40) : fromAgentState
  const assignedAgent = input.assigned_agent ? safeText(input.assigned_agent, "assigned_agent", 64) : null
  const parentEventId = input.parent_event_id ? safeText(input.parent_event_id, "parent_event_id", 120) : null
  const queueOrder = input.queue_order ? safeList(input.queue_order, "queue_order", { limit: 1000 }) : null
  const prUrl = input.event_type === "pr_opened" ? safeText(input.pr_url, "pr_url", 500) : null
  const prBaseBranch = input.event_type === "pr_opened" ? safeText(input.base_branch, "base_branch", 200) : null
  const prHeadBranch = input.event_type === "pr_opened" ? safeText(input.head_branch, "head_branch", 200) : null
  const prState = input.event_type === "pr_opened" ? safeText(input.state, "state", 20) : null
  const openedBy = input.event_type === "pr_opened" ? safeText(input.opened_by, "opened_by", 120) : null
  const event = {
    event_id: input.event_id ? safeText(input.event_id, "event_id", 120) : randomUUID(),
    work_id: workId,
    work_type: workType,
    source_agent: sourceAgent,
    waiting_on: input.waiting_on ? (normalizeWaitingOn(input.waiting_on) ?? safeText(input.waiting_on, "waiting_on", 32)) : null,
    summary,
    task_contract: taskContract,
    changed_files: changedFiles,
    checks,
    timestamp,
    event_type: input.event_type,
    item_type: input.item_type,
    item_id: itemId,
    source: safeText(input.source || "local", "source", 80),
    title,
    owner,
    agent: input.agent ? safeText(input.agent, "agent", 120) : null,
    progress,
    agent_name: agentName,
    pane_id: paneId,
    profile,
    model,
    ...(input.event_type === "agent_status_changed" ? {
      agent_state: state,
      herdr_status: herdrStatus,
      previous_agent_state: previousAgentState,
      previous_herdr_status: input.previous_herdr_status
        ? safeText(input.previous_herdr_status, "previous_herdr_status", 80)
        : null,
      from_agent_state: fromAgentState,
    } : isAgentEvent ? {} : {
      status,
      previous_status: previousStatus,
      from_status: fromStatus,
    }),
    queue_order: queueOrder,
    assigned_agent: assignedAgent,
    worker_briefing_path: briefingPath,
    chore_folder_path: choreFolderPath,
    parent_event_id: parentEventId,
    ...(input.event_type === "pr_opened" ? {
      task_id: itemId,
      pr_url: prUrl,
      base_branch: prBaseBranch,
      head_branch: prHeadBranch,
      state: prState,
      opened_by: openedBy,
    } : {}),
    updated_at: timestamp,
  }
  return appendEvent(event, { eventPath })
}

export async function syncAgentStatusEvents(agents, { eventPath = EVENT_LOG_PATH, now = new Date() } = {}) {
  const latestByPane = new Map()
  for (const event of await readEvents(eventPath, { types: ["agent_status_changed"] })) {
    if (event.pane_id) latestByPane.set(event.pane_id, event)
  }

  const published = []
  for (const agent of agents || []) {
    const paneId = agent.pane_id || agent.paneId
    const agentName = agent.name || agent.agent_name
    const herdrStatus = agent.herdr_status || agent.agent_status || agent.status || "unknown"
    const state = agentState(herdrStatus)
    if (!paneId || !agentName) continue
    const previous = latestByPane.get(paneId)
    const previousHerdrStatus = previous?.herdr_status || previous?.status || "unknown"
    const previousState = previous?.agent_state || agentState(previousHerdrStatus)
    if (previousState === state) continue
    const event = await appendProgressEvent({
      event_type: "agent_status_changed",
      item_type: "agent",
      item_id: paneId,
      source_agent: agentName,
      source: "herdr-sync",
      summary: `${agentName} state ${previousState} -> ${state}`,
      agent_name: agentName,
      pane_id: paneId,
      profile: agent.profile || null,
      model: agent.model || agent.model_id || null,
      from_agent_state: previousState,
      previous_agent_state: previousState,
      previous_herdr_status: previousHerdrStatus,
      agent_state: state,
      herdr_status: herdrStatus,
      updated_at: now.toISOString(),
    }, { eventPath, now })
    latestByPane.set(paneId, event)
    published.push(event)
  }
  return published
}
