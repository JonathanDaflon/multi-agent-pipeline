#!/usr/bin/env node

import { collectUsage, defaultStateDir, readUsage, setManualLimit, usagePaths } from "../src/usage.mjs"
import { parseArgs } from "node:util"

const USAGE = `Usage:
  collect-usage.mjs                       collect local usage once and print the pills
  collect-usage.mjs --set <owner> [--window "Label=percent[@reset]"]... [--spent N] [--cap N] [--resets "text"]
Owners: claude-team, claude-enterprise, opencode`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    set: { type: "boolean" },
    window: { type: "string", multiple: true },
    spent: { type: "string" },
    cap: { type: "string" },
    resets: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
})

if (values.help) {
  console.log(USAGE)
  process.exit(0)
}

const stateDir = defaultStateDir()

try {
  if (values.set) {
    const owner = positionals[0]
    if (!owner) throw new Error("--set needs an owner")
    const patch = {}
    if (values.window?.length) {
      patch.windows = values.window.map((text) => {
        const [label, rest = ""] = text.split("=")
        const [percent, resets] = rest.split("@")
        if (!label || !Number.isFinite(Number(percent))) throw new Error(`bad --window ${text}`)
        return { label, percent: Number(percent), ...(resets ? { resets_at: resets } : {}) }
      })
    }
    if (values.spent != null) patch.spent = Number(values.spent)
    if (values.cap != null) patch.cap = Number(values.cap)
    if (values.resets) patch.resets_at = values.resets
    await setManualLimit(usagePaths(stateDir).manual, owner, patch)
  } else {
    await collectUsage({ stateDir })
  }
  const usage = await readUsage({ stateDir })
  for (const owner of usage.owners) console.log(`${owner.owner.padEnd(18)} ${owner.state.padEnd(9)} ${owner.text}`)
} catch (error) {
  console.error(error.message || String(error))
  console.error(USAGE)
  process.exitCode = 1
}
