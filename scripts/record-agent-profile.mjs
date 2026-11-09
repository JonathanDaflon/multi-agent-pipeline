#!/usr/bin/env node

import { recordAgentProfile } from "../src/agent-profile-record.mjs"
import { loadMasterProfiles } from "../src/master-profile.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { callerClaudeEnvironment, verifyClaudeEnvironment } from "../src/seat-profile.mjs"

const repoRoot = resolveRepoRoot(import.meta.url)
const args = process.argv.slice(2)
const [agentName, paneId, profile, model] = args

try {
  if (args.length < 3 || args.length > 4) {
    throw new Error("Usage: record-agent-profile.mjs <agent-name> <pane-id> <opencode|claude-team|claude-enterprise> [model]")
  }
  // Verify, never infer: a Claude profile is recorded only when this shell runs on its config dir.
  if (profile !== "opencode") {
    const profiles = await loadMasterProfiles()
    const { environment } = await callerClaudeEnvironment()
    verifyClaudeEnvironment({
      profileName: profile,
      configDir: profiles.profiles[profile]?.configDir,
      environment,
    })
  }
  const result = await recordAgentProfile({ repoRoot, agentName, paneId, profile, model: model || null })
  process.stdout.write(`${JSON.stringify(result)}\n`)
} catch (error) {
  console.error(error.message || String(error))
  process.exitCode = 1
}
