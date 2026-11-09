#!/usr/bin/env node

import { formatLayerHealth, layerHealth, LAYER_HEALTH_MAX_CHARS } from "../src/layer-health.mjs"
import { loadLayerWorld } from "../src/layer-world.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { getConfig } from "../src/core/config.mjs"

const root = resolveRepoRoot(import.meta.url)
const [layer, ...flags] = process.argv.slice(2)
const json = flags.includes("--json")

function fail(message) {
  console.error(message)
  process.exit(2)
}

if (!["work", "task"].includes(layer) || flags.some((flag) => flag !== "--json")) {
  fail("Usage: node scripts/layer-health.mjs <work|task> [--json]")
}
let profile
try { profile = getConfig({ root }).environment.QA_DASHBOARD_MASTER_PROFILE }
catch (error) { fail(error.message || String(error)) }
if (layer === "work" && !["opencode", "claude-enterprise"].includes(profile)) {
  fail(`Refused: the work layer reads tracker-derived status. Profile "${profile}" is not allowed. Set QA_DASHBOARD_MASTER_PROFILE=opencode or claude-enterprise, or use the task layer.`)
}

const result = layerHealth(layer, await loadLayerWorld(layer, { root }))
const output = json ? JSON.stringify(result) : formatLayerHealth(result)
if (output.length > LAYER_HEALTH_MAX_CHARS) fail("layer-health output is too large")
process.stdout.write(`${output}\n`)
