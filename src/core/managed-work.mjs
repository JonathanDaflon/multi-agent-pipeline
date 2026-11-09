import { createHash } from "node:crypto"

// Pure helpers over a list of events (as read by readProgressEvents).

const hashOf = (event) => createHash("sha256").update(JSON.stringify(event)).digest("hex").slice(0, 16)

function itemKey(event) {
  if (event.event_type === "needs_human") return event.work_id
  if (event.event_type === "proposal") return event.proposal_id
  return null
}

function latestItems(events) {
  const latest = new Map()
  events.forEach((event, index) => {
    const key = itemKey(event)
    if (key) latest.set(key, { event, index })
  })
  return latest
}

function decisionsFor(events, key) {
  return events.map((event, index) => ({ event, index }))
    .filter(({ event }) => event.event_type === "decision" && event.work_id === key)
}

// Returns null when the item is open, else the status that closed it.
// A proposal closes by state, by a decision after it, or by a decision_status
// marker on its latest event. A newer event from an agent reopens it.
function closure(events, id, { event, index }) {
  if (event.event_type === "proposal" && event.state !== "proposed") return event.state
  const later = decisionsFor(events, id).filter((decision) => decision.index > index)
  if (later.length) return later[later.length - 1].event.status || "decided"
  if (event.event_type === "proposal" && event.decision_status) return event.decision_status
  return null
}

function describe(id, event) {
  return {
    id,
    kind: event.event_type === "proposal" ? "proposal" : event.kind,
    type: event.event_type,
    summary: event.event_type === "proposal"
      ? { layer: event.layer, expected_effect: event.expected_effect, cheapest_alternative: event.cheapest_alternative }
      : { reason: event.reason, proposed_answer: event.proposed_answer },
    version: hashOf(event),
    event_id: event.event_id,
  }
}

// Latest item event wins. A decision after it closes the item.
export function pendingItems(events) {
  const pending = []
  for (const [id, item] of latestItems(events)) {
    if (closure(events, id, item)) continue
    pending.push(describe(id, item.event))
  }
  return pending
}

// Items whose latest decision is deferred. They stay out of pendingItems.
export function deferredItems(events) {
  const deferred = []
  for (const [id, item] of latestItems(events)) {
    if (closure(events, id, item) !== "deferred") continue
    const decisions = decisionsFor(events, id)
    const last = decisions[decisions.length - 1]?.event
    deferred.push({ ...describe(id, item.event), decided_at: last?.timestamp || null })
  }
  return deferred
}

const PROPOSAL_STATE_FOR = { approved: "promoted", rejected: "rejected" }

// Idempotent by decision_id. Does not write; the caller appends decision and,
// for a proposal, result.proposal_event.
export function applyDecision(events, decision) {
  const seen = events.find((event) => event.event_type === "decision" && event.decision_id === decision.decision_id)
  if (seen) {
    const same = seen.work_id === decision.work_id && seen.status === decision.status && seen.version === decision.version
    return same ? { ok: true, duplicate: true, event: seen } : { ok: false, reason: "decision_id_conflict" }
  }
  const item = latestItems(events).get(decision.work_id)
  if (!item) return { ok: false, reason: "unknown_item" }
  const current = hashOf(item.event)
  if (closure(events, decision.work_id, item)) return { ok: false, reason: "already_decided", current_version: current }
  if (decision.version !== current) return { ok: false, reason: "stale", current_version: current }
  const result = { ok: true, duplicate: false, event: decision }
  if (item.event.event_type === "proposal") {
    const state = PROPOSAL_STATE_FOR[decision.status]
    const source = item.event
    result.proposal_event = {
      event_type: "proposal",
      proposal_id: source.proposal_id,
      state: state || "proposed",
      layer: source.layer,
      recurrence_key: source.recurrence_key,
      evidence: source.evidence,
      cheapest_alternative: source.cheapest_alternative,
      expected_effect: source.expected_effect,
      priority: source.priority ?? null,
      ...(state ? {} : { decision_status: decision.status }),
      source_agent: decision.source_agent,
      summary: `proposal ${source.proposal_id} ${state || decision.status}`.slice(0, 300),
    }
  }
  return result
}

export function frictionRecurrence(events, { threshold = 3 } = {}) {
  const counts = new Map()
  for (const event of events) {
    if (event.event_type !== "friction" || !event.recurrence_key) continue
    counts.set(event.recurrence_key, (counts.get(event.recurrence_key) || 0) + 1)
  }
  return [...counts].map(([recurrence_key, count]) => ({ recurrence_key, count, autoHigh: count >= threshold }))
    .sort((a, b) => b.count - a.count || a.recurrence_key.localeCompare(b.recurrence_key))
}

// Open = latest state is proposed and no decision closed it. Duplicate = same
// (layer, recurrence_key) and not rejected.
export function proposalCap(events, max = 3, candidate = null) {
  const live = []
  const open = []
  for (const [id, item] of latestItems(events)) {
    if (item.event.event_type !== "proposal") continue
    if (!["proposed", "promoted"].includes(item.event.state)) continue
    live.push(item.event)
    if (!closure(events, id, item)) open.push(item.event)
  }
  const duplicate = candidate
    ? live.find((event) => event.layer === candidate.layer && event.recurrence_key === candidate.recurrence_key)
    : null
  const reason = duplicate ? "duplicate" : open.length >= max ? "cap" : null
  return { allowed: !reason, reason, open: open.length, max, duplicate_of: duplicate?.proposal_id || null }
}

// Tiny flag parser for the managed-work scripts: --name value pairs only.
export function parseFlags(argv, allowed) {
  const values = {}
  const args = [...argv]
  while (args.length) {
    const flag = args.shift()
    if (!flag.startsWith("--") || !allowed.includes(flag.slice(2)) || !args.length) {
      throw new Error(`Usage flags: ${allowed.map((name) => `--${name}`).join(" ")}`)
    }
    const name = flag.slice(2).replace(/-/g, "_")
    const value = args.shift()
    if (name === "evidence") (values.evidence ||= []).push(value)
    else values[name] = value
  }
  return values
}
