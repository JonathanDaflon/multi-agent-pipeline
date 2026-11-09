#!/usr/bin/env node

import { join } from "node:path"

import { recordDecisionLocked } from "../src/core/decision-writer.mjs"
import { parseFlags } from "../src/core/managed-work.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { getConfig } from "../src/core/config.mjs"

// Appends a decision event (under a lock) only when applyDecision accepts it.
const root = resolveRepoRoot(import.meta.url)
const eventPath = getConfig({ root }).environment.PROGRESS_EVENT_LOG

try {
  const flags = parseFlags(process.argv.slice(2), ["work", "status", "body", "version", "decision-id", "agent"])
  const decision = {
    event_type: "decision",
    decision_id: flags.decision_id,
    work_id: flags.work,
    status: flags.status,
    body: flags.body ?? null,
    version: flags.version,
    source_agent: flags.agent || "user",
    summary: `decision ${flags.status} on ${flags.work}`,
  }
  const result = await recordDecisionLocked({ eventPath, decision, sourceAgent: decision.source_agent })
  if (!result.ok) {
    console.log(JSON.stringify(result))
    process.exitCode = 1
  } else if (result.duplicate) {
    console.log(JSON.stringify({ ok: true, duplicate: true, decision_id: decision.decision_id }))
  } else {
    console.log(JSON.stringify({ ok: true, duplicate: false, decision_id: result.event.decision_id, event_id: result.event.event_id }))
  }
} catch (error) {
  console.log(JSON.stringify({ ok: false, reason: error.message || String(error) }))
  process.exitCode = 1
}
