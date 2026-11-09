#!/usr/bin/env node

import { join } from "node:path"

import { appendManagedEvent } from "../src/core/event-types.mjs"
import { parseFlags } from "../src/core/managed-work.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { getConfig } from "../src/core/config.mjs"

// Writes a scope_drift event. The task master triages it.
const root = resolveRepoRoot(import.meta.url)
const eventPath = getConfig({ root }).environment.PROGRESS_EVENT_LOG

try {
  const flags = parseFlags(process.argv.slice(2), [
    "task", "finding", "why", "evidence", "blocks-original-goal", "kind", "agent",
  ])
  if (!["true", "false"].includes(flags.blocks_original_goal)) {
    throw new Error("--blocks-original-goal must be true or false")
  }
  const event = await appendManagedEvent({
    event_type: "scope_drift",
    task_id: flags.task,
    finding: flags.finding,
    why: flags.why,
    evidence: flags.evidence || [],
    blocks_original_goal: flags.blocks_original_goal === "true",
    kind: flags.kind,
    source_agent: flags.agent || getConfig({ root }).environment.QA_DASHBOARD_AGENT || "agent",
    summary: `scope drift on ${flags.task}`,
  }, { eventPath })
  console.log(JSON.stringify({ ok: true, event_id: event.event_id }))
} catch (error) {
  console.log(JSON.stringify({ ok: false, reason: error.message || String(error) }))
  process.exitCode = 1
}
