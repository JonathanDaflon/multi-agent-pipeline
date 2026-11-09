#!/usr/bin/env node

import { copyFile, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// Dry run by default: it prints the exact statusLine change for each config dir. Only --apply writes,
// and it backs up each settings.json first. Nothing is copied between the two config dirs.

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`
}

// The statusLine command that records usage and keeps the command already there. Input is read once
// and given to both, so the existing command still gets the same JSON.
export function recorderCommand({ nodePath, scriptPath, existing }) {
  const recorder = `"${nodePath}" "${scriptPath}"`
  if (!existing) return recorder
  const script = `input=$(cat); printf "%s" "$input" | ${recorder} >/dev/null 2>&1; printf "%s" "$input" | ${existing}`
  return `sh -c ${shellQuote(script)}`
}

export function withStatusline(settings, command) {
  return { ...settings, statusLine: { type: "command", command } }
}

// Decides what one config dir needs. Already recording: nothing. Otherwise the recorder is added in
// front of the command that is there, so no command is lost. Enterprise with no command gets the
// existing monitor, so its status line keeps working.
export function planStatusline({ settings, nodePath, scriptPath, fallback = null }) {
  const current = typeof settings.statusLine?.command === "string" ? settings.statusLine.command : null
  if (current && current.includes(scriptPath)) return { action: "already", before: current, after: current }
  const existing = current || fallback
  const after = recorderCommand({ nodePath, scriptPath, existing })
  return { action: current ? "wrap" : "install", before: current, after }
}

export async function runInstall({
  apply = false,
  targets,
  nodePath,
  scriptPath,
  fallbacks = {},
  now = new Date(),
  log = (line) => process.stdout.write(`${line}\n`),
}) {
  const plan = []
  for (const [owner, path] of Object.entries(targets)) {
    const settings = JSON.parse(await readFile(path, "utf8"))
    const step = planStatusline({ settings, nodePath, scriptPath, fallback: fallbacks[owner] ?? null })
    plan.push({ owner, path, ...step })
    log(`${owner} (${path})`)
    if (step.action === "already") {
      log("  already recording usage; nothing to change")
      continue
    }
    log(`  ${step.action === "wrap" ? "keeps the existing command and adds the recorder before it" : "installs the recorder"}`)
    log(`  before: ${JSON.stringify(step.before)}`)
    log(`  after:  ${JSON.stringify(step.after)}`)
    if (apply) {
      const backup = `${path}.bak-${now.toISOString().replace(/[:.]/g, "-")}`
      await copyFile(path, backup)
      await writeFile(path, `${JSON.stringify(withStatusline(settings, step.after), null, 2)}\n`, { mode: 0o600 })
      log(`  wrote ${path} (backup ${backup})`)
    }
  }
  if (!apply) log("Dry run. Nothing was written. Re-run with --apply to write these changes.")
  return plan
}

async function main() {
  const apply = process.argv.includes("--apply")
  const scriptPath = resolve(fileURLToPath(new URL("./statusline-usage.mjs", import.meta.url)))
  await runInstall({
    apply,
    nodePath: process.execPath,
    scriptPath,
    targets: {
      "claude-team": join(homedir(), ".claude-team", "settings.json"),
      "claude-enterprise": join(homedir(), ".claude", "settings.json"),
    },
    fallbacks: { "claude-enterprise": join(homedir(), ".claude", "scripts", "claude-code-monitor.sh") },
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
