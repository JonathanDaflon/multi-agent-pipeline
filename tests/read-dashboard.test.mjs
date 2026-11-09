import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { access, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import { getConfig } from "../src/core/config.mjs"
import { parseReadDashboardArgs, runReadDashboard } from "../src/read-dashboard.mjs"

const ROOT = resolve(new URL("..", import.meta.url).pathname)
const SCRIPT = join(ROOT, "scripts", "read-dashboard.mjs")

function testConfig() {
  return getConfig({
    root: ROOT,
    env: { ...process.env, QA_DASHBOARD_API_PORT: "1", QA_DASHBOARD_READ_TIMEOUT_MS: "100" },
  })
}

test("read-dashboard argument parser validates view, format, and helper options", () => {
  assert.deepEqual(parseReadDashboardArgs(["--view", "service,agents", "--format", "text", "--helper", "pane-1", "--target", "master"], "orchestrator"), {
    views: ["service", "agents"], format: "text", helper: true, helperTarget: "pane-1", target: "master", help: false,
  })
  assert.throws(() => parseReadDashboardArgs(["--watcher"], "orchestrator"), /Unknown option/)
  assert.throws(() => parseReadDashboardArgs(["--view", "watcher"], "orchestrator"), /Unknown view/)
  assert.throws(() => parseReadDashboardArgs(["--format", "yaml"], "orchestrator"), /--format must be json or text/)
})

test("read-dashboard collects one selected view with injected fetch and a fixed timestamp", async () => {
  const calls = []
  const result = await runReadDashboard(["--view", "service"], {
    config: testConfig(),
    now: () => new Date("2026-10-29T12:00:00.000Z"),
    herdr: { raw: async () => { throw new Error("Herdr should not be called") } },
    fetchImpl: async (url) => {
      calls.push(url)
      return { status: 200, ok: true, text: async () => JSON.stringify({ ok: true }) }
    },
  })
  assert.equal(result.exitCode, 0)
  const report = JSON.parse(result.stdout)
  assert.equal(report.capturedAt, "2026-10-29T12:00:00.000Z")
  assert.deepEqual(report.views.service.data, { ok: true })
  assert.equal(calls.length, 2, "selected API view plus the master-profile lookup")
})

test("read-dashboard help and invalid arguments return wrapper-ready output", async () => {
  const config = testConfig()
  const help = await runReadDashboard(["--help"], { config })
  assert.equal(help.exitCode, 0)
  assert.match(help.stdout, /--view <name\[,name\.\.\.\]>/)
  assert.doesNotMatch(help.stdout, /--watcher|--interval|--event-log/)
  const invalid = await runReadDashboard(["--watcher"], { config })
  assert.equal(invalid.exitCode, 2)
  assert.match(invalid.stderr, /Unknown option/)
})

test("read-dashboard CLI prints one JSON report and writes no watch log", async () => {
  const home = await mkdtemp(join(tmpdir(), "qa-read-dashboard-home-"))
  try {
    const output = execFileSync(process.execPath, [SCRIPT, "--view", "service"], {
      cwd: ROOT,
      env: { ...process.env, HOME: home, QA_DASHBOARD_API_PORT: "1", QA_DASHBOARD_READ_TIMEOUT_MS: "100" },
      encoding: "utf8",
    })
    const report = JSON.parse(output)
    assert.ok(report.capturedAt)
    assert.equal(report.views.service.ok, false)
    await assert.rejects(access(join(home, ".local", "state", "qa-dashboard", "dashboard-watch.jsonl")))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
