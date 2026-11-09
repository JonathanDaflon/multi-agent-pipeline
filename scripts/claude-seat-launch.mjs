#!/usr/bin/env node

import { launchClaudeSeat } from "../src/claude-seat-launch.mjs"
import { loadSeats } from "../src/core/seats.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"

const root = resolveRepoRoot(import.meta.url)
const usage = "Usage: claude-seat-launch.mjs <seat> --model <model>"
const args = process.argv.slice(2)
const seat = args.shift()
let model = null
while (args.length) {
  const flag = args.shift()
  if (flag !== "--model" || model !== null || !args.length) {
    console.error(usage)
    process.exit(2)
  }
  model = args.shift()
}

try {
  if (!seat || !model) throw new Error(usage)
  const result = await launchClaudeSeat({
    repoRoot: root,
    seat,
    model,
    seats: await loadSeats(),
  })
  process.stdout.write(`${JSON.stringify(result)}\n`)
} catch (error) {
  console.error(error.message || String(error))
  process.exitCode = 1
}
