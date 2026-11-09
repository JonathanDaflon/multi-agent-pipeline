#!/usr/bin/env node

import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createHerdr } from "../src/herdr/herdr.mjs"
import { claimSeat, loadSeats } from "../src/core/seats.mjs"
import { loadMasterProfiles } from "../src/master-profile.mjs"
import { callerClaudeEnvironment, verifyClaudeEnvironment } from "../src/seat-profile.mjs"
import { getConfig } from "../src/core/config.mjs"

const usage = "Usage: seat-claim.mjs <seat> --pane <id> --profile <profile> --model <model>"
const args = process.argv.slice(2)
const seat = args.shift()
const values = { pane: null, profile: null, model: null }
while (args.length) {
  const flag = args.shift()
  const key = { "--pane": "pane", "--profile": "profile", "--model": "model" }[flag]
  if (!key || values[key] !== null || !args.length) {
    console.error(usage)
    process.exit(2)
  }
  values[key] = args.shift()
}

try {
  if (!seat || !values.pane || !values.profile || !values.model) throw new Error(usage)
  const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
  const root = getConfig({ root: scriptRoot }).environment.QA_DASHBOARD_ROOT || scriptRoot
  const seats = await loadSeats(join(root, "config", "seats.json"))
  // Verify, never infer: a Claude seat is claimed only from a shell on its profile's config dir.
  if (values.profile !== "opencode") {
    const profiles = await loadMasterProfiles()
    const { environment } = await callerClaudeEnvironment()
    verifyClaudeEnvironment({
      profileName: values.profile,
      configDir: profiles.profiles[values.profile]?.configDir,
      environment,
    })
  }
  const result = await claimSeat({
    repoRoot: root,
    seat,
    paneId: values.pane,
    profile: values.profile,
    model: values.model,
    seats,
    listAgents: () => createHerdr({ cwd: root }).list(),
  })
  process.stdout.write(`${JSON.stringify(result)}\n`)
} catch (error) {
  console.error(error.message || String(error))
  process.exitCode = 1
}
