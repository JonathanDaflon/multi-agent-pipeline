#!/usr/bin/env node

import { join } from "node:path"

import { appendProgressEvent } from "../src/progress-events.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { getConfig } from "../src/core/config.mjs"

const root = resolveRepoRoot(import.meta.url)
const eventPath = getConfig({ root }).environment.PROGRESS_EVENT_LOG
const input = process.argv[2]

if (!input) {
  console.error('Usage: append-progress-event.mjs \'{"event_type":"ask",...}\'')
  process.exit(2)
}

try {
  const event = JSON.parse(input)
  const result = await appendProgressEvent(event, { eventPath })
  console.log(JSON.stringify(result))
} catch (error) {
  console.error(error.message || String(error))
  process.exitCode = 1
}
