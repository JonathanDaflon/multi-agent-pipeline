import { agentState } from "../../agent-state.mjs"

// Pure: the agent_status_changed events the Herdr agent list implies, given the events
// already read this cycle. The cycle appends them; nothing here touches the log.
export function planAgentStatusEvents({ agents = [], events, now }) {
  const latestByPane = new Map()
  for (const event of events) {
    if (event.event_type === "agent_status_changed" && event.pane_id) latestByPane.set(event.pane_id, event)
  }
  const planned = []
  for (const agent of agents) {
    const paneId = agent.pane_id || agent.paneId
    const agentName = agent.name || agent.agent_name
    const herdrStatus = agent.herdr_status || agent.agent_status || agent.status || "unknown"
    const state = agentState(herdrStatus)
    if (!paneId || !agentName) continue
    const previous = latestByPane.get(paneId)
    const previousHerdrStatus = previous?.herdr_status || previous?.status || "unknown"
    const previousState = previous?.agent_state || agentState(previousHerdrStatus)
    if (previousState === state) continue
    const event = {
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
    }
    planned.push(event)
    latestByPane.set(paneId, event)
  }
  return planned
}
