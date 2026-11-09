#!/usr/bin/env node

import { ensureHelperWakeWatcher, helperWakeRestartStatus, restartHelperWakeWatcher } from "../src/helper-wake-restart.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"

const root = resolveRepoRoot(import.meta.url)
const args = process.argv.slice(2)
if (args.length > 1 || (args.length === 1 && !["--status", "--ensure"].includes(args[0]))) {
  console.error("Usage: helper-wake-restart.mjs [--status|--ensure]")
  process.exit(2)
}

try {
  const result = args[0] === "--status"
    ? await helperWakeRestartStatus({ repoRoot: root })
    : args[0] === "--ensure"
      ? await ensureHelperWakeWatcher({ repoRoot: root })
      : await restartHelperWakeWatcher({ repoRoot: root })
  process.stdout.write(`${JSON.stringify(result)}\n`)
} catch (error) {
  console.error(String(error.message || error).replace(/[\r\n]+/g, " "))
  process.exitCode = 1
}
