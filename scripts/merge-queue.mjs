#!/usr/bin/env node

import { mergeReviewedQueue } from "../src/flow/merge-queue.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"

const root = resolveRepoRoot(import.meta.url)
const args = process.argv.slice(2)
let slug = null
let agentName = null
while (args.length) {
  const arg = args.shift()
  if (arg === "--agent" && !agentName && args.length) agentName = args.shift()
  else if (!arg.startsWith("-") && !slug) slug = arg
  else {
    console.error("Usage: merge-queue.mjs [<slug>] --agent <name>")
    process.exit(2)
  }
}

try {
  process.stdout.write(`${JSON.stringify(await mergeReviewedQueue({ repoRoot: root, slug, agentName }))}\n`)
} catch (error) {
  console.error(error.message || String(error))
  process.exitCode = 1
}
