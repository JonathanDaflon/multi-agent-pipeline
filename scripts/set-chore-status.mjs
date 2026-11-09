#!/usr/bin/env node

import { setChoreStatus } from "../src/chore-status.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"

const USAGE = "Usage: set-chore-status.mjs <slug> <status> [--waiting-on task-master|user|host] [--agent <name>] [--reason <text>] [--expect <status>]\n"
  + "changes_requested needs --agent (the reviewer) and --reason; after two rounds it becomes blocked on the task master."
const root = resolveRepoRoot(import.meta.url)
const args = process.argv.slice(2)
const slug = args.shift()
const status = args.shift()
const options = { "--waiting-on": null, "--agent": null, "--reason": null, "--expect": null }

while (args.length) {
  const flag = args.shift()
  if (!(flag in options) || options[flag] != null || !args.length) {
    console.error(USAGE)
    process.exit(2)
  }
  options[flag] = args.shift()
}

try {
  const result = await setChoreStatus({
    repoRoot: root,
    slug,
    status,
    waitingOn: options["--waiting-on"],
    agent: options["--agent"],
    reason: options["--reason"],
    expect: options["--expect"],
  })
  console.log(JSON.stringify(result))
} catch (error) {
  console.error(error.message || String(error))
  process.exitCode = 1
}
