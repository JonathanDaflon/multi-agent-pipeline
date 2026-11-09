#!/usr/bin/env node

import { access, copyFile, mkdir } from "node:fs/promises"
import { dirname, join, resolve, relative } from "node:path"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { getConfig } from "../src/core/config.mjs"

const repoRoot = resolveRepoRoot(import.meta.url)
const home = resolve(getConfig({ root: repoRoot }).settings.home)
const apply = process.argv[2] === "--apply"
if (process.argv.length > (apply ? 3 : 2) || (process.argv[2] && process.argv[2] !== "--apply")) {
  console.error("Usage: scripts/install-publish.mjs [--apply]")
  process.exit(2)
}

const copies = [
  {
    source: join(repoRoot, ".claude", "skills", "publish", "SKILL.md"),
    destination: join(home, ".claude", "skills", "publish", "SKILL.md"),
  },
  {
    source: join(repoRoot, ".opencode", "command", "publish.md"),
    destination: join(home, ".config", "opencode", "command", "publish.md"),
  },
]

try {
  for (const file of copies) await access(file.source)
  if (apply) {
    for (const file of copies) {
      await mkdir(dirname(file.destination), { recursive: true, mode: 0o700 })
      await copyFile(file.source, file.destination)
    }
  }
  process.stdout.write(`${JSON.stringify({
    mode: apply ? "installed" : "preview",
    network_access: false,
    copies: copies.map((file) => ({
      from: relative(repoRoot, file.source),
      to: file.destination,
    })),
    claude_team_touched: false,
    next: apply ? "installed locally" : "run with --apply to copy these files",
  })}\n`)
} catch (error) {
  console.error(error.message || String(error))
  process.exitCode = 1
}
