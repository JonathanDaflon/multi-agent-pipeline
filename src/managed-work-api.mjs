import { readProgressEvents } from "./progress-board.mjs"
import { validateEvent } from "./core/event-types.mjs"
import { recordDecisionLocked } from "./core/decision-writer.mjs"
import { deferredItems, frictionRecurrence, pendingItems } from "./core/managed-work.mjs"

// Handlers for the Managed Work card. They return { status, body } so the
// server can send them as JSON. No raw event bodies leave this file.

const CLOSED_REASONS = new Set(["unknown_item", "stale", "already_decided", "not_open", "decision_id_conflict"])

const plain = (value) => (typeof value === "string" ? value : "")

function summaryText(summary) {
  return Object.values(summary || {}).map(plain).filter(Boolean).join(" | ")
}

export async function buildManagedWorkPayload({ eventPath, now = new Date() }) {
  const events = await readProgressEvents(eventPath)
  const byId = new Map(events.map((event) => [event.event_id, event]))
  const pending = pendingItems(events)
  const versions = new Map(pending.map((item) => [item.id, item.version]))
  const friction = frictionRecurrence(events)
  const autoHigh = new Set(friction.filter((entry) => entry.autoHigh).map((entry) => entry.recurrence_key))

  const toItem = (item) => ({
    id: item.id,
    kind: item.kind,
    type: item.type,
    summary: summaryText(item.summary),
    version: item.version,
    event_id: item.event_id,
    created_at: byId.get(item.event_id)?.timestamp || null,
    work_id: item.id,
  })
  const items = pending.map(toItem)
  const deferred = deferredItems(events).map((item) => ({ ...toItem(item), decided_at: item.decided_at }))
  const openIds = new Set(pending.map((item) => item.id))
  const deferredIds = new Set(deferred.map((item) => item.id))

  const latest = new Map()
  for (const event of events) if (event.event_type === "proposal") latest.set(event.proposal_id, event)
  const proposals = [...latest.values()].map((event) => ({
    proposal_id: event.proposal_id,
    layer: event.layer,
    state: event.state,
    evidence_count: Array.isArray(event.evidence) ? event.evidence.length : 0,
    cheapest_alternative: plain(event.cheapest_alternative),
    expected_effect: plain(event.expected_effect),
    priority: event.priority || null,
    auto_high: autoHigh.has(event.recurrence_key),
    decided: !openIds.has(event.proposal_id) && !deferredIds.has(event.proposal_id) && event.state === "proposed",
    version: versions.get(event.proposal_id) || null,
  }))

  return {
    items,
    deferred,
    proposals,
    friction,
    counts: {
      pending: items.length,
      deferred: deferred.length,
      proposals: proposals.filter((proposal) => proposal.state === "proposed" && openIds.has(proposal.proposal_id)).length,
    },
    generated_at: now.toISOString(),
  }
}

export async function handleManagedWorkGet(options) {
  return { status: 200, body: await buildManagedWorkPayload(options) }
}

// payload: { decision_id, work_id, status, body, version }
// stage: optional async function, best effort. Its failure never fails the request.
export async function handleManagedWorkDecision(payload, { eventPath, stage, onChanged } = {}) {
  return decide(payload, { eventPath, stage, onChanged })
}

async function decide(payload, { eventPath, stage, onChanged }) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { status: 400, body: { ok: false, reason: "body must be an object" } }
  }
  const decision = {
    event_type: "decision",
    decision_id: payload.decision_id,
    work_id: payload.work_id,
    status: payload.status,
    body: payload.body ?? null,
    version: payload.version,
    source_agent: "user",
    summary: `decision ${plain(payload.status)} on ${plain(payload.work_id)}`.slice(0, 300),
  }
  const verdict = validateEvent(decision)
  if (!verdict.ok) return { status: 400, body: { ok: false, reason: "invalid", errors: verdict.errors } }

  const result = await recordDecisionLocked({ eventPath, decision, sourceAgent: "user" })
  if (!result.ok) {
    if (result.reason === "invalid") return { status: 400, body: { ok: false, reason: "invalid", errors: result.errors } }
    const known = CLOSED_REASONS.has(result.reason)
    return {
      status: known ? 409 : 400,
      body: { ok: false, reason: result.reason, ...(result.current_version ? { current_version: result.current_version } : {}) },
    }
  }
  if (result.duplicate) return { status: 200, body: { ok: true, duplicate: true, event_id: result.event.event_id } }
  const event = result.event

  try { onChanged?.() } catch {}
  if (stage) {
    try { await stage({ decision_id: event.decision_id, work_id: event.work_id, status: event.status }) } catch {}
  }
  return { status: 200, body: { ok: true, event_id: event.event_id } }
}
