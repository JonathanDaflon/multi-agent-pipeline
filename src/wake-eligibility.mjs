// Names that must never receive helper-wake prompts, plus the runtime override.
// The task master (task-master, or fable until restarted) is the task master's chat; task-1 is the user's own task helper.
import { getConfig } from "./core/config.mjs"
import { taskMasterNames } from "./core/seats.mjs"

const WAKE_EXCLUDED_NAMES = new Set([...taskMasterNames(), "task-1"])

export function wakeExcludedNames(env = getConfig().environment) {
  const names = new Set(WAKE_EXCLUDED_NAMES)
  for (const name of String(env.QA_DASHBOARD_WAKE_EXCLUDE || "").split(",")) {
    if (name.trim()) names.add(name.trim())
  }
  return names
}

// Herdr may omit this flag for a detected Claude pane that is already at its prompt.
export function interactiveReady(agent) {
  if (agent.interactive_ready === true) return true
  return agent.interactive_ready === undefined && (agent.agent || agent.kind) === "claude"
}
