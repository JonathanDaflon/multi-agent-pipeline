const AGENT_STATES = new Set(["active", "idle", "waiting-for-you", "unknown"])

export function agentState(herdrStatus) {
  switch (String(herdrStatus || "").trim().toLowerCase()) {
    case "working": return "active"
    case "idle":
    case "done": return "idle"
    case "blocked": return "waiting-for-you"
    default: return "unknown"
  }
}

export function agentStateLabel(state) {
  switch (AGENT_STATES.has(state) ? state : "unknown") {
    case "active": return "ACTIVE"
    case "idle": return "IDLE"
    case "waiting-for-you": return "WAITING FOR YOU"
    default: return "UNKNOWN"
  }
}

export function agentStateClass(state) {
  return `agent-state-${AGENT_STATES.has(state) ? state : "unknown"}`
}

export function herdrAgentStatus(agent) {
  return agent?.herdr_status || agent?.agent_status || agent?.status || "unknown"
}

export function withAgentState(agent) {
  const herdrStatus = herdrAgentStatus(agent)
  const { agent_status: _agentStatus, status: _status, ...rest } = agent || {}
  return {
    ...rest,
    agent_state: agentState(herdrStatus),
    herdr_status: herdrStatus,
  }
}
