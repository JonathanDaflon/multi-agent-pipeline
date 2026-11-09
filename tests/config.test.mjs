import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { join } from "node:path"
import test from "node:test"
import { createConfig, printableConfig, QA_DASHBOARD_ENV_NAMES } from "../src/core/config.mjs"

const ROOT = resolve(new URL("..", import.meta.url).pathname)

test("config loads handoff and profiles with validated defaults", () => {
  const config = createConfig({ env: {}, root: ROOT, home: "/home/test", platform: "linux" })
  assert.equal(config.handoff.model, JSON.parse(readFileSync(join(ROOT, "config", "handoff.json"), "utf8")).model)
  assert.equal(config.profiles.defaultProfile, "opencode")
  assert.equal(config.settings.masterProfile, "opencode")
  assert.equal(config.settings.masterAgentName, "work-manager")
  assert.equal(config.settings.apiPort, 4318)
  assert.equal(config.settings.webPort, 4317)
  assert.equal(config.settings.stateDir, "/home/test/.local/state/qa-dashboard")
  assert.equal(config.settings.maxParallelChores, 3)
  assert.ok(QA_DASHBOARD_ENV_NAMES.every((name) => Object.hasOwn(config.defaults, name)), "each QA_DASHBOARD setting has a declared default")
  assert.ok(QA_DASHBOARD_ENV_NAMES.every((name) => Object.hasOwn(config.environment, name)), "each QA_DASHBOARD setting is exposed")
})

test("config applies environment overrides and validates constrained settings", () => {
  const config = createConfig({
    env: {
      QA_DASHBOARD_MASTER_PROFILE: "claude-team",
      QA_DASHBOARD_API_PORT: "4320",
      QA_DASHBOARD_MAX_PARALLEL_CHORES: "2",
      QA_DASHBOARD_WAKE_MODE: "poll",
    },
    root: ROOT,
    home: "/home/test",
  })
  assert.equal(config.settings.masterProfile, "claude-team")
  assert.equal(config.settings.masterAgentName, "claude-master")
  assert.equal(config.settings.apiPort, 4320)
  assert.equal(config.settings.maxParallelChores, 2)
  assert.equal(config.settings.wakeMode, "poll")
  assert.throws(() => createConfig({ env: { QA_DASHBOARD_API_PORT: "0" }, root: ROOT }), /QA_DASHBOARD_API_PORT/)
  assert.throws(() => createConfig({ env: { QA_DASHBOARD_MASTER_PROFILE: "unknown" }, root: ROOT }), /QA_DASHBOARD_MASTER_PROFILE/)
  assert.throws(() => createConfig({ env: { QA_DASHBOARD_WAKE_MODE: "other" }, root: ROOT }), /QA_DASHBOARD_WAKE_MODE/)
})

test("printable config includes every dashboard setting and masks secrets", () => {
  const config = createConfig({
    env: {
      ANTHROPIC_API_KEY: "claude-secret",
    },
    root: ROOT,
    home: "/home/test",
  })
  const printable = printableConfig(config)
  assert.ok(QA_DASHBOARD_ENV_NAMES.every((name) => Object.hasOwn(printable.environment, name)))
  const serialized = JSON.stringify(printable)
  for (const secret of ["claude-secret"]) {
    assert.doesNotMatch(serialized, new RegExp(secret))
  }
  assert.match(serialized, /<masked>/)
})

test("print-config CLI prints valid masked JSON and rejects extra arguments", () => {
  const script = join(ROOT, "scripts", "print-config.mjs")
  const output = execFileSync(process.execPath, [script], {
    encoding: "utf8",
    env: { ...process.env, ANTHROPIC_API_KEY: "do-not-print-this" },
  })
  const parsed = JSON.parse(output)
  assert.equal(parsed.settings.masterProfile, "opencode")
  assert.equal(parsed.environment.ANTHROPIC_API_KEY, "<masked>")
  assert.doesNotMatch(output, /do-not-print-this/)
  assert.throws(() => execFileSync(process.execPath, [script, "extra"], { encoding: "utf8" }), /Usage/)
})
