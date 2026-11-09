// The task master is the only coordinating role. "orchestrator" is the retired name.
// It still parses in old events and chore records, so readers map it to the task master.
// Nothing new writes it: the write paths accept only the task master's name.
export const TASK_MASTER = "task-master"

const RETIRED_ALIASES = Object.freeze({ orchestrator: TASK_MASTER })

// The role a stored name means now. Unknown names pass through unchanged.
export function roleOf(value) {
  if (value == null) return value
  const text = String(value)
  return Object.hasOwn(RETIRED_ALIASES, text) ? RETIRED_ALIASES[text] : text
}

export function isTaskMaster(value) {
  return roleOf(value) === TASK_MASTER
}
