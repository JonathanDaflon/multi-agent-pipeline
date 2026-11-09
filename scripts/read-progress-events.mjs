#!/usr/bin/env node
import { roleOf, TASK_MASTER } from "../src/core/roles.mjs"

import { readCursor, readEvents, writeCursor } from "../src/core/event-log.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { getConfig } from "../src/core/config.mjs"

const root = resolveRepoRoot(import.meta.url)
const eventPath = getConfig({ root }).environment.PROGRESS_EVENT_LOG
const args = process.argv.slice(2)
const options = { subscriber: TASK_MASTER }
while (args.length) {
  const flag = args.shift()
  if (!["--subscriber", "--agent", "--work-id", "--after"].includes(flag) || !args.length) {
    console.error("Usage: read-progress-events.mjs [--subscriber task-master|helper] [--agent name --work-id id] [--after event-id]")
    process.exit(2)
  }
  options[flag.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = args.shift()
}

options.subscriber = roleOf(options.subscriber)
if (!new Set([TASK_MASTER, "helper"]).has(options.subscriber)) {
  console.error("subscriber must be task-master or helper")
  process.exit(2)
}
if (options.subscriber === "helper" && (!options.agent || !options.workId)) {
  console.error("helper subscription requires --agent and --work-id")
  process.exit(2)
}

try {
  // Each subscription keeps its own stored cursor. --after overrides it for this read only.
  const name = options.subscriber === "helper" ? `helper-${options.agent}-${options.workId}` : TASK_MASTER
  const after = options.after ?? await readCursor(name)
  const all = await readEvents(eventPath, { after })
  const events = options.subscriber === "helper"
    ? all.filter((event) => event.assigned_agent === options.agent && event.work_id === options.workId)
    : all
  const cursor = all.at(-1)?.event_id ?? after ?? null
  if (cursor) await writeCursor(name, cursor)
  process.stdout.write(`${JSON.stringify({
    subscriber: options.subscriber,
    agent: options.subscriber === "helper" ? options.agent : null,
    work_id: options.subscriber === "helper" ? options.workId : null,
    events,
    cursor,
  }, null, 2)}\n`)
} catch (error) {
  console.error(error.message || String(error))
  process.exitCode = 1
}
