import { agentState } from "./agent-state.mjs"

const STATE_GROUPS = [
  { status: "active", label: "Active" },
  { status: "idle", label: "Idle" },
  { status: "waiting-for-you", label: "Waiting for you" },
  { status: "unknown", label: "Other" },
]

export function groupHelpersByState(agents = []) {
  const grouped = new Map(STATE_GROUPS.map(({ status }) => [status, []]))
  for (const agent of agents) {
    grouped.get(agentState(agent.agent_state || agent.herdr_status || agent.status)).push(agent)
  }
  return STATE_GROUPS.flatMap(({ status, label }) => {
    const members = grouped.get(status).sort((left, right) =>
      String(left.name || "").localeCompare(String(right.name || "")))
    return members.length ? [{ status, label, count: members.length, agents: members }] : []
  })
}
