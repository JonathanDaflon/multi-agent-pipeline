#!/usr/bin/env node

import { join } from "node:path"

import { appendManagedEvent } from "../src/core/event-types.mjs"
import { parseFlags } from "../src/core/managed-work.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { getConfig } from "../src/core/config.mjs"

// Writes a needs_human event. It shows on the Managed Work card.
const root = resolveRepoRoot(import.meta.url)
const eventPath = getConfig({ root }).environment.PROGRESS_EVENT_LOG

try {
  const flags = parseFlags(process.argv.slice(2), ["work", "kind", "reason", "proposed-answer", "agent"])
  const event = await appendManagedEvent({
    event_type: "needs_human",
    work_id: flags.work,
    kind: flags.kind,
    reason: flags.reason,
    proposed_answer: flags.proposed_answer,
    source_agent: flags.agent || getConfig({ root }).environment.QA_DASHBOARD_AGENT || "agent",
    summary: `needs human ${flags.kind} on ${flags.work}`,
  }, { eventPath })
  console.log(JSON.stringify({ ok: true, event_id: event.event_id }))
} catch (error) {
  console.log(JSON.stringify({ ok: false, reason: error.message || String(error) }))
  process.exitCode = 1
}
