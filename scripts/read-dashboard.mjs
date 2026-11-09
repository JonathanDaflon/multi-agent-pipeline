#!/usr/bin/env node

import { runReadDashboard } from "../src/read-dashboard.mjs"

try {
  const result = await runReadDashboard(process.argv.slice(2))
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.exitCode) process.exitCode = result.exitCode
} catch (error) {
  process.stderr.write(`${String(error.message || error).replace(/[\r\n]+/g, " ")}\n`)
  process.exitCode = 1
}
