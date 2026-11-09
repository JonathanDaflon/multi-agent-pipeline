import { join } from "node:path"
import { readProgressEvents } from "./progress-board.mjs"
import { appendProgressEvent } from "./progress-events.mjs"

const PROFILE_NAMES = new Set(["opencode", "claude-team", "claude-enterprise"])

export async function recordAgentProfile({
  repoRoot,
  agentName,
  paneId,
  profile,
  model = null,
  eventPath = join(repoRoot, "chores", "events.jsonl"),
}) {
  if (!agentName || !paneId || !PROFILE_NAMES.has(profile)) {
    throw new Error("agent name, pane, and explicit profile are required")
  }

  const events = await readProgressEvents(eventPath)
  const existing = [...events].reverse().find((event) =>
    ["agent_profile_recorded", "agent_status_changed", "helper_started"].includes(event.event_type)
    && event.pane_id === paneId
    && event.profile === profile
  )
  if (existing) return { recorded: false, event_id: existing.event_id, profile }

  const event = await appendProgressEvent({
    event_type: "agent_profile_recorded",
    item_type: "agent",
    item_id: paneId,
    source_agent: "profile-recorder",
    source: "explicit-profile-record",
    summary: `Recorded ${profile} profile for ${agentName}`,
    agent_name: agentName,
    pane_id: paneId,
    profile,
    model,
    status: "recorded",
  }, { eventPath })
  return { recorded: true, event_id: event.event_id, profile }
}
