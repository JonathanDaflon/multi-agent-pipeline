#!/usr/bin/env node

import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { releaseSeat, loadSeats } from "../src/core/seats.mjs"
import { getConfig } from "../src/core/config.mjs"

const seat = process.argv[2]
if (!seat || process.argv.length !== 3) {
  console.error("Usage: seat-release.mjs <seat>")
  process.exit(2)
}

try {
  const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
  const root = getConfig({ root: scriptRoot }).environment.QA_DASHBOARD_ROOT || scriptRoot
  const seats = await loadSeats(join(root, "config", "seats.json"))
  const result = await releaseSeat({ repoRoot: root, seat, seats })
  process.stdout.write(`${JSON.stringify(result)}\n`)
} catch (error) {
  console.error(error.message || String(error))
  process.exitCode = 1
}
