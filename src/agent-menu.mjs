import { compareAgents, poolOf } from "./agent-names.mjs"
import { agentState } from "./agent-state.mjs"
import { progressColor, progressTone, statusLabel } from "./progress-view.mjs"

const MENU_GROUPS = [
  { pool: "master", label: "MASTERS" },
  { pool: "chore", label: "CHORE" },
  { pool: "ask", label: "ASK" },
  { pool: "task", label: "TASK" },
  { pool: "other", label: "OTHER" },
]

const STATE_DOTS = {
  active: { tone: "working", tooltip: "working" },
  idle: { tone: "idle", tooltip: "idle" },
  "waiting-for-you": { tone: "blocked", tooltip: "blocked" },
  unknown: { tone: "unknown", tooltip: "starting or unknown" },
}

// Helpers grouped by pool under dividers, empty groups left out. Inside a group,
// order follows the agent name (chore-2 before chore-10, opencode before team).
export function agentMenuGroups(agents = []) {
  const byPool = new Map(MENU_GROUPS.map(({ pool }) => [pool, []]))
  for (const agent of agents) {
    const pool = agent.pool || poolOf(agent.name)
    byPool.get(byPool.has(pool) ? pool : "other").push(agent)
  }
  return MENU_GROUPS.flatMap(({ pool, label }) => {
    const members = byPool.get(pool).sort((left, right) => compareAgents(left.name || "", right.name || ""))
    return members.length ? [{ pool, label, count: members.length, agents: members }] : []
  })
}

// One dot per agent. Server-mapped agent_state wins; raw Herdr status is the fallback.
export function agentStateDot(agent) {
  const state = STATE_DOTS[agent.agent_state] ? agent.agent_state : agentState(agent.herdr_status || agent.status)
  return STATE_DOTS[state] || STATE_DOTS.unknown
}

// Profile and model as one line, for example "OpenCode gpt-6-luna".
export function agentPillText(agent, profileLabel) {
  const model = agent.model ? String(agent.model).split("/").pop() : ""
  return [profileLabel, model].filter(Boolean).join(" ")
}

export function agentRowModel(agent, profileLabel) {
  const name = agent.name || "unnamed agent"
  return {
    name: agent.display || name,
    title: agent.display || name,
    dot: agentStateDot(agent),
  }
}

// Fill width, level and label for one agent row. null hides the fill and the text.
export function contextRowModel(context) {
  if (!context || !Number.isFinite(context.percent)) return null
  const percent = Math.min(100, Math.max(0, context.percent))
  return { width: `${percent}%`, level: context.level }
}

// The item an agent is working on, with its status tone for the header. linkedWork is
// the agent's progress entry (assigned_work_*). items is the progress board items.
export function workLinkFor(linkedWork, items = [], choreStates) {
  if (!linkedWork?.assigned_work_key || !linkedWork.assigned_work_type) return null
  const item = items.find((candidate) => candidate.id === linkedWork.assigned_work_key)
  const color = item ? progressColor(item, choreStates) : null
  return {
    key: linkedWork.assigned_work_key,
    type: String(linkedWork.assigned_work_type).toUpperCase(),
    label: linkedWork.assigned_work_title || linkedWork.assigned_work_id || "",
    status: item?.status ? statusLabel(item.status, choreStates, item.type) : "",
    tone: item ? progressTone(item, choreStates) : "open",
    ...(color ? { color } : {}),
  }
}
