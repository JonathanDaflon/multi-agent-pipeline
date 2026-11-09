#!/usr/bin/env node

import { createHerdr } from "../src/herdr/herdr.mjs"
import { readHelperWakeStatus } from "../src/helper-wake-status.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { getConfig } from "../src/core/config.mjs"
import { writeMasterHandoff } from "../src/master-handoff.mjs"

const root = resolveRepoRoot(import.meta.url)
const config = getConfig({ root })
let agents = []
try { agents = await createHerdr({ env: config.environment }).list() } catch {}

async function readLayers() {
  try {
    const response = await fetch(`http://127.0.0.1:${config.settings.apiPort}/api/layers`, { signal: AbortSignal.timeout(5_000) })
    if (!response.ok) return { error: `dashboard answered ${response.status}` }
    return await response.json()
  } catch {
    return { error: "dashboard unreachable: start it with ./bin/qa-dashboard" }
  }
}

try {
  const result = await writeMasterHandoff({
    repoRoot: root,
    stateDir: config.settings.stateDir,
    agents,
    watcherStatus: await readHelperWakeStatus({ repoRoot: root }),
    layers: await readLayers(),
    masterProfile: config.settings.masterProfile,
  })
  process.stdout.write(`${JSON.stringify(result)}\n`)
} catch (error) {
  process.stderr.write(`${String(error.message || error).replace(/[\r\n]+/g, " ")}\n`)
  process.exitCode = 1
}
