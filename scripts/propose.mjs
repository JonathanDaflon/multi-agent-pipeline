#!/usr/bin/env node

import { randomUUID } from "node:crypto"
import { join } from "node:path"

import { readProgressEvents } from "../src/progress-board.mjs"
import { appendManagedEvent } from "../src/core/event-types.mjs"
import { parseFlags, proposalCap } from "../src/core/managed-work.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { getConfig } from "../src/core/config.mjs"

// Writes a proposal event with state proposed. Never creates a chore.
const root = resolveRepoRoot(import.meta.url)
const eventPath = getConfig({ root }).environment.PROGRESS_EVENT_LOG

try {
  const flags = parseFlags(process.argv.slice(2), [
    "layer", "recurrence-key", "evidence", "cheapest-alternative", "expected-effect", "proposal-id", "agent",
  ])
  const proposal = {
    event_type: "proposal",
    proposal_id: flags.proposal_id || `p-${randomUUID().slice(0, 8)}`,
    state: "proposed",
    layer: flags.layer,
    recurrence_key: flags.recurrence_key,
    evidence: flags.evidence || [],
    cheapest_alternative: flags.cheapest_alternative,
    expected_effect: flags.expected_effect,
    priority: null,
    source_agent: flags.agent || getConfig({ root }).environment.QA_DASHBOARD_AGENT || "agent",
    summary: `proposal ${flags.recurrence_key}`,
  }
  const cap = proposalCap(await readProgressEvents(eventPath), 3, proposal)
  if (!cap.allowed) {
    console.log(JSON.stringify({ ok: false, reason: cap.reason, open: cap.open, duplicate_of: cap.duplicate_of }))
    process.exitCode = 1
  } else {
    const event = await appendManagedEvent(proposal, { eventPath })
    console.log(JSON.stringify({ ok: true, proposal_id: event.proposal_id, event_id: event.event_id }))
  }
} catch (error) {
  console.log(JSON.stringify({ ok: false, reason: error.message || String(error) }))
  process.exitCode = 1
}
