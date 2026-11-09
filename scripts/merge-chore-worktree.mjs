#!/usr/bin/env node

import { mergeReviewedQueue } from "../src/flow/merge-queue.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"

const root = resolveRepoRoot(import.meta.url)
const [slug] = process.argv.slice(2)
if (!slug || process.argv.length !== 3) {
  console.error("Usage: merge-chore-worktree.mjs <reviewed-slug>")
  process.exit(2)
}

try {
  const result = await mergeReviewedQueue({ repoRoot: root, slug, agentName: "user" })
  process.stdout.write(`${JSON.stringify(result)}\n`)
} catch (error) {
  process.stderr.write(`${String(error.message || error).replace(/[\r\n]+/g, " ")}\n`)
  process.exitCode = 1
}
