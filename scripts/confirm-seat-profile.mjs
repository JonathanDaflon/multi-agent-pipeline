#!/usr/bin/env node

import { loadMasterProfiles } from "../src/master-profile.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { claudeAncestorPid, confirmSeatProfile } from "../src/seat-profile.mjs"

const root = resolveRepoRoot(import.meta.url)
const seat = process.argv[2]

if (!seat || process.argv.length > 3) {
  console.error("Usage: confirm-seat-profile.mjs <seat>")
  process.exit(2)
}

try {
  const result = await confirmSeatProfile({
    repoRoot: root,
    seat,
    profiles: await loadMasterProfiles(),
    environment: process.env,
    paneId: process.env.HERDR_PANE_ID,
    claudePid: await claudeAncestorPid(process.ppid),
  })
  process.stdout.write(`${JSON.stringify(result)}\n`)
  if (!result.ok) process.exitCode = 1
} catch (error) {
  console.error(error.message || String(error))
  process.exitCode = 1
}
