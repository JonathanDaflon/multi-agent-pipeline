import { roleOf } from "./roles.mjs"

// What a blocker may name. "orchestrator" is the retired name for the task master; it is
// accepted and stored as "task-master". Anything else is null.
export const WAITING_ON = Object.freeze(["task-master", "user", "host"])

export function normalizeWaitingOn(value) {
  if (value == null) return null
  const text = roleOf(String(value).trim())
  return WAITING_ON.includes(text) ? text : null
}
