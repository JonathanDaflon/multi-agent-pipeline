#!/usr/bin/env node

import { createHerdr } from "../src/herdr/herdr.mjs"
import { ensureHelperWakeWatcher } from "../src/helper-wake-restart.mjs"
import { readHelperWakeStatus } from "../src/helper-wake-status.mjs"
import { buildMasterBootSnapshot, formatMasterBootSnapshot } from "../src/master-boot.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { getConfig } from "../src/core/config.mjs"

const root = resolveRepoRoot(import.meta.url)
const config = getConfig({ root })
let agents = []
let herdrAvailable = true
try { agents = await createHerdr().list() }
catch { herdrAvailable = false }

// Boot starts the wake watcher when none runs (or restarts it on stale code), so a
// master never begins its session with wakes off. QA_DASHBOARD_BOOT_ENSURE=0 skips
// it (tests on synthetic repos must never start a real watcher).
const watcherBoot = !config.settings.bootEnsure
  ? { action: "skipped" }
  : await ensureHelperWakeWatcher({ repoRoot: root })
    .catch((error) => ({ action: "failed", error: error.message || String(error) }))
const watcherStatus = await readHelperWakeStatus({ repoRoot: root })

// The same view as the dashboard's observability card.
async function readLayers() {
  const port = config.settings.apiPort
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/layers`, { signal: AbortSignal.timeout(5_000) })
    if (!response.ok) return { error: `dashboard answered ${response.status}` }
    return await response.json()
  } catch {
    return { error: "dashboard unreachable: start it with ./bin/qa-dashboard" }
  }
}

const snapshot = await buildMasterBootSnapshot({
  repoRoot: root,
  agents,
  watcherStatus,
  watcherBoot,
  layers: await readLayers(),
  masterProfile: config.settings.masterProfile,
})
if (!herdrAvailable && snapshot.watcher) snapshot.watcher.herdr_available = false
process.stdout.write(`${formatMasterBootSnapshot(snapshot)}\n`)
