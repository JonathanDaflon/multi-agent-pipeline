#!/usr/bin/env node

import { fileURLToPath } from "node:url"
import { getConfig, printableConfig } from "../src/core/config.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"

if (process.argv.length > 2) {
  process.stderr.write("Usage: scripts/print-config.mjs\n")
  process.exit(2)
}

try {
  const root = resolveRepoRoot(import.meta.url)
  process.stdout.write(`${JSON.stringify(printableConfig(getConfig({ root })), null, 2)}\n`)
} catch (error) {
  process.stderr.write(`${String(error.message || error).replace(/[\r\n]+/g, " ")}\n`)
  process.exitCode = 1
}
