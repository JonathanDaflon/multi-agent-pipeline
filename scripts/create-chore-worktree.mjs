#!/usr/bin/env node

import { createChoreWorktree } from "../src/chore-worktrees.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { getConfig } from "../src/core/config.mjs"

const root = resolveRepoRoot(import.meta.url)
const slug = process.argv[2]

if (!slug || process.argv.length > 3) {
  console.error("Usage: create-chore-worktree.mjs <slug>")
  process.exit(2)
}

try {
  process.stdout.write(`${JSON.stringify(await createChoreWorktree({
    repoRoot: root,
    slug,
    worktreeRoot: getConfig({ root }).environment.QA_DASHBOARD_WORKTREE_ROOT,
  }))}\n`)
} catch (error) {
  console.error(error.message || String(error))
  process.exitCode = 1
}
