#!/usr/bin/env node

import { join } from "node:path"
import { getConfig } from "../src/core/config.mjs"
import { recordStatusline, statuslineLine } from "../src/statusline-usage.mjs"

// Reads the statusLine JSON from stdin. Any failure prints an empty line and still exits 0,
// so the status line of Claude Code never breaks.
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)

try {
  const path = join(getConfig().settings.stateDir, "usage-statusline.json")
  const parsed = await recordStatusline({ text: Buffer.concat(chunks).toString("utf8"), env: process.env, path })
  process.stdout.write(`${statuslineLine(parsed)}\n`)
} catch {
  process.stdout.write("\n")
}
