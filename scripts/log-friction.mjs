#!/usr/bin/env node

import { join } from "node:path"

import { appendManagedEvent } from "../src/core/event-types.mjs"
import { parseFlags } from "../src/core/managed-work.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { getConfig } from "../src/core/config.mjs"

const root = resolveRepoRoot(import.meta.url)
const eventPath = getConfig({ root }).environment.PROGRESS_EVENT_LOG

try {
  const flags = parseFlags(process.argv.slice(2), ["class", "layer", "item", "recurrence-key", "interruptions", "minutes", "agent"])
  const cost = {}
  if (flags.interruptions !== undefined) cost.interruptions = Number(flags.interruptions)
  if (flags.minutes !== undefined) cost.minutes = Number(flags.minutes)
  const event = await appendManagedEvent({
    event_type: "friction",
    class: flags.class,
    layer: flags.layer,
    item_id: flags.item,
    recurrence_key: flags.recurrence_key,
    ...(Object.keys(cost).length ? { cost } : {}),
    source_agent: flags.agent || getConfig({ root }).environment.QA_DASHBOARD_AGENT || "agent",
    summary: `friction ${flags.class} on ${flags.item}`,
  }, { eventPath })
  console.log(JSON.stringify({ ok: true, event_id: event.event_id }))
} catch (error) {
  console.log(JSON.stringify({ ok: false, reason: error.message || String(error) }))
  process.exitCode = 1
}
