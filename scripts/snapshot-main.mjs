#!/usr/bin/env node

import { snapshotMain } from "../src/main-snapshot.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"

const root = resolveRepoRoot(import.meta.url)
if (process.argv.length !== 2) {
  console.error("Usage: snapshot-main.mjs")
  process.exit(2)
}

try {
  process.stdout.write(`${JSON.stringify(await snapshotMain({ repoRoot: root }))}\n`)
} catch (error) {
  console.error(error.message || String(error))
  process.exitCode = 1
}
