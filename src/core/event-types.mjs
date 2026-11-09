import { randomUUID } from "node:crypto"
import { mkdir, open } from "node:fs/promises"
import { dirname } from "node:path"

// Managed-work event vocabulary. These types are not in the appendProgressEvent
// whitelist, so they use appendManagedEvent below. Same file, same mode, same
// one-line-per-event format. readProgressEvents keeps their extra fields.

const oneOf = (...values) => ({ oneOf: values })
const text = (limit = 300) => ({ text: limit })
const nullableText = (limit = 1000) => ({ text: limit, nullable: true })
const list = (limit = 40) => ({ list: limit })

export const FRICTION_CLASSES = Object.freeze([
  "handrolled", "missed_wake", "ineffective_communication", "state_ambiguity",
  "source_of_truth_drift", "scope_drift", "waiting_on_human", "rework", "tool_failure",
])
export const LAYERS = Object.freeze(["work", "task", "helper", "human"])
export const PROPOSAL_STATES = Object.freeze(["proposed", "promoted", "rejected", "implemented"])
export const DECISION_STATUSES = Object.freeze(["approved", "changes_requested", "rejected", "deferred"])

// Required fields per type. Keep small.
export const EVENT_SHAPES = Object.freeze({
  task_ready: { task_id: text(160) },
  unit_started: { task_id: text(160), unit_id: text(160) },
  scope_drift: {
    task_id: text(160), finding: text(), why: text(), evidence: list(),
    blocks_original_goal: { bool: true }, kind: oneOf("prerequisite", "adjacent"),
  },
  needs_human: {
    work_id: text(160), reason: text(), proposed_answer: text(),
    kind: oneOf("decision", "approval", "promote_ask", "scope_drift", "seat_profile"),
  },
  decision: {
    decision_id: text(120), work_id: text(160), status: oneOf(...DECISION_STATUSES),
    body: nullableText(), version: text(64),
  },
  unit_merged: { task_id: text(160), unit_id: text(160) },
  task_status_derived: { task_id: text(160), status: text(80) },
  seat_occupied: {
    seat: text(64), agent_name: text(64), pane_id: text(80),
    profile: oneOf("opencode", "claude-team", "claude-enterprise"), model: text(120),
  },
  seat_vacated: { seat: text(64), reason: oneOf("released", "pane_gone") },
  seat_profile_confirmed: {
    seat: text(64), pane_id: text(80), profile: oneOf("opencode", "claude-team", "claude-enterprise"),
    config_dir: nullableText(120), claude_pid: { text: 20, nullable: true },
  },
  tracker_write_done: { task_id: text(160), action: text(120) },
  tracker_write_failed: { task_id: text(160), action: text(120), error: text() },
  friction: {
    class: oneOf(...FRICTION_CLASSES), layer: oneOf(...LAYERS), item_id: text(160),
    recurrence_key: text(120),
  },
  proposal: {
    proposal_id: text(120), state: oneOf(...PROPOSAL_STATES), layer: oneOf("work", "task"),
    recurrence_key: text(120), evidence: list(), cheapest_alternative: text(),
    expected_effect: text(), priority: { nullable: true, oneOf: ["high", "normal", "low"] },
  },
})
export const MANAGED_EVENT_TYPES = Object.freeze(Object.keys(EVENT_SHAPES))

// Team profile helpers carry statuses and ids only. Reject restricted field names.
const FORBIDDEN_FIELD = /tracker_body|comment|customer/i
const SENSITIVE = [
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bBearer\s+\S+/i,
  /\b\d{3}-\d{2}-\d{4}\b/,
  /(?<![A-Za-z0-9])(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}(?![A-Za-z0-9])/,
]

function forbiddenKey(value, path = "") {
  if (!value || typeof value !== "object") return null
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_FIELD.test(key)) return `${path}${key}`
    const nested = forbiddenKey(child, `${path}${key}.`)
    if (nested) return nested
  }
  return null
}

function plainText(value, limit) {
  if (typeof value !== "string") return "must be a string"
  if (value.length > limit) return `exceeds ${limit} characters`
  if (/[<>]/.test(value) && /<\/?[a-z][^>]*>/i.test(value)) return "must be plain text"
  if (SENSITIVE.some((pattern) => pattern.test(value))) return "contains sensitive data"
  return null
}

function checkField(value, rule) {
  if (value === null || value === undefined) return rule.nullable ? null : "is required"
  if (rule.oneOf && !rule.oneOf.includes(value)) return `must be one of: ${rule.oneOf.join(", ")}`
  if (rule.bool && typeof value !== "boolean") return "must be a boolean"
  if (rule.text !== undefined) {
    if (!rule.nullable && !String(value).trim()) return "is required"
    return plainText(value, rule.text)
  }
  if (rule.list !== undefined) {
    if (!Array.isArray(value)) return "must be a list"
    if (value.length > rule.list) return "has too many entries"
    for (const entry of value) {
      const problem = plainText(entry, 240)
      if (problem) return `entry ${problem}`
    }
  }
  return null
}

// Returns { ok, errors }. Never throws.
export function validateEvent(event) {
  if (!event || typeof event !== "object" || Array.isArray(event)) return { ok: false, errors: ["event must be an object"] }
  const shape = EVENT_SHAPES[event.event_type]
  if (!shape) return { ok: false, errors: ["unsupported managed event_type"] }
  const errors = []
  const bad = forbiddenKey(event)
  if (bad) errors.push(`field ${bad} is not allowed`)
  for (const [field, rule] of Object.entries(shape)) {
    const problem = checkField(event[field], rule)
    if (problem) errors.push(`${field} ${problem}`)
  }
  if (event.event_type === "friction" && event.cost !== undefined && event.cost !== null) {
    const cost = event.cost
    const valid = typeof cost === "object" && !Array.isArray(cost)
      && Object.keys(cost).every((key) => ["interruptions", "minutes"].includes(key))
      && Object.values(cost).every((number) => Number.isFinite(number) && number >= 0)
    if (!valid) errors.push("cost must be {interruptions, minutes} with non-negative numbers")
  }
  if (event.event_type === "proposal" && event.evidence?.length === 0) errors.push("evidence must cite friction events")
  return { ok: errors.length === 0, errors }
}

// Item id used for base-field compatibility with the existing reader.
function itemIdOf(event) {
  return event.item_id || event.work_id || event.proposal_id || event.task_id || event.decision_id
}

export function buildManagedEvent(input, { now = new Date() } = {}) {
  const verdict = validateEvent(input)
  if (!verdict.ok) throw new Error(verdict.errors.join("; "))
  const timestamp = input.timestamp || now.toISOString()
  if (!Number.isFinite(Date.parse(timestamp))) throw new Error("timestamp must be a valid date")
  const sourceProblem = plainText(String(input.source_agent || ""), 120)
  if (!input.source_agent || sourceProblem) throw new Error(`source_agent ${sourceProblem || "is required"}`)
  const itemId = itemIdOf(input)
  return {
    ...input,
    event_id: input.event_id || randomUUID(),
    item_type: "managed",
    item_id: itemId,
    work_id: input.work_id || itemId,
    work_type: "managed",
    source: input.source || "managed-work",
    summary: input.summary || input.event_type,
    timestamp,
    updated_at: timestamp,
  }
}

// Validates and appends exactly one line. Same format as appendProgressEvent.
export async function appendManagedEvent(input, { eventPath, now = new Date() } = {}) {
  const event = buildManagedEvent(input, { now })
  const serialized = `${JSON.stringify(event)}\n`
  if (serialized.length > 65_536) throw new Error("event record exceeds 65536 characters")
  await mkdir(dirname(eventPath), { recursive: true, mode: 0o700 })
  const handle = await open(eventPath, "a", 0o600)
  try {
    await handle.writeFile(serialized, "utf8")
    await handle.sync()
  } finally {
    await handle.close()
  }
  return event
}
