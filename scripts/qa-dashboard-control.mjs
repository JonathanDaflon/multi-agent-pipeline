#!/usr/bin/env node

import { runDashboardControl } from "../src/qa-dashboard-control.mjs"

try {
  const result = await runDashboardControl(process.argv.slice(2), { scriptUrl: import.meta.url })
  process.stdout.write(result.stdout || "")
  if (result.exitCode) process.exitCode = result.exitCode
} catch (error) {
  process.stderr.write(`${String(error.message || error).replace(/[\r\n]+/g, " ")}\n`)
  process.exitCode = 1
}
