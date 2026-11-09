#!/usr/bin/env node

import { newChore } from "../src/new-chore.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"

try {
  const result = await newChore({ args: process.argv.slice(2), repoRoot: resolveRepoRoot(import.meta.url) })
  process.stdout.write(`${JSON.stringify(result)}\n`)
} catch (error) {
  process.stderr.write(`${String(error.message || error).replace(/[\r\n]+/g, " ")}\n`)
  process.exitCode = 1
}
