#!/usr/bin/env node

import { readNextHelperAction } from "../src/helper-loop.mjs"
import { loadMasterProfiles } from "../src/master-profile.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { claudeAncestorPid, requireSeatProfile } from "../src/seat-profile.mjs"

const root = resolveRepoRoot(import.meta.url)
const args = process.argv.slice(2)
const flags = args.filter((arg) => arg.startsWith("--"))
const positional = args.filter((arg) => !arg.startsWith("--"))

if (positional.length !== 1 || flags.some((flag) => flag !== "--reviewer")) {
  console.error("Usage: helper-next.mjs <agent-name> [--reviewer]")
  process.exit(2)
}
const [agentName] = positional
// --reviewer offers only reviews; it never starts, resumes or claims work.
const reviewerOnly = flags.includes("--reviewer")

try {
  // A Claude seat gets no action until its profile is confirmed for this pane and process.
  const gate = await requireSeatProfile({
    repoRoot: root,
    seat: agentName,
    profiles: await loadMasterProfiles(),
    environment: process.env,
    paneId: process.env.HERDR_PANE_ID,
    claudePid: await claudeAncestorPid(process.ppid),
  })
  if (!gate.ok) throw new Error(`seat ${agentName} is not confirmed: ${gate.reason}`)
  process.stdout.write(`${JSON.stringify(await readNextHelperAction({ repoRoot: root, agentName, reviewerOnly }))}\n`)
} catch (error) {
  console.error(error.message || String(error))
  process.exitCode = 1
}
