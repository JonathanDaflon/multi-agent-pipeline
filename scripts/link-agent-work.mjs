#!/usr/bin/env node

import { createHerdr } from "../src/herdr/herdr.mjs"
import { getConfig } from "../src/core/config.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { linkAgentWork, parseLinkAgentWorkArgs } from "../src/agent-work-link.mjs"

try {
  const repoRoot = resolveRepoRoot(import.meta.url)
  const config = getConfig({ root: repoRoot })
  const args = parseLinkAgentWorkArgs(process.argv.slice(2))
  const result = await linkAgentWork({ ...args, repoRoot, eventPath: config.environment.PROGRESS_EVENT_LOG, herdr: createHerdr({ env: config.environment }) })
  process.stdout.write(`${JSON.stringify(result)}\n`)
} catch (error) {
  process.stderr.write(`${String(error.message || error).replace(/[\r\n]+/g, " ")}\n`)
  process.exitCode = 1
}
