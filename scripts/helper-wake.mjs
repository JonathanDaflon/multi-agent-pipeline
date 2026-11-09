#!/usr/bin/env node

import { runHelperWakeOnce, runHelperWakeWatcher } from "../src/helper-wake.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"

const root = resolveRepoRoot(import.meta.url)
const mode = process.argv[2]

if (!["--watch", "--once"].includes(mode) || process.argv.length !== 3) {
  console.error("Usage: helper-wake.mjs --watch|--once")
  process.exit(2)
}
try {
  if (mode === "--once") {
    const result = await runHelperWakeOnce({ repoRoot: root })
    process.stdout.write(`${JSON.stringify(result)}\n`)
    if (result.agentListUnavailable) process.exitCode = 1
  } else {
    const started = await runHelperWakeWatcher({ repoRoot: root })
    if (!started) {
      console.error("Helper wake watcher did not start; see ~/.local/state/qa-dashboard/helper-wake.log")
      process.exitCode = 1
    }
  }
} catch (error) {
  console.error(error.message || String(error))
  process.exitCode = 1
}
