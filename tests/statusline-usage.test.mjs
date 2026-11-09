import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { planStatusline, runInstall, withStatusline } from "../scripts/install-statusline-usage.mjs"
import { buildUsage, limitEntry } from "../src/usage.mjs"
import {
  ownerFromEnvironment, parseStatuslineInput, recordStatusline, statuslineLine, statuslineWindows,
  STATUSLINE_MAX_AGE_MS,
} from "../src/statusline-usage.mjs"

const NOW = Date.parse("2026-10-29T12:00:00.000Z")
const TEAM_ENV = { CLAUDE_CONFIG_DIR: "/home/me/.claude-team" }
const ENTERPRISE_ENV = { CLAUDE_CONFIG_DIR: "/home/me/.claude" }
const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)))

const sample = (overrides = {}) => JSON.stringify({
  rate_limits: {
    five_hour: { used_percentage: 42.4, resets_at: "2026-10-29T15:00:00.000Z" },
    seven_day: { used_percentage: 18, resets_at: "2026-11-02T20:00:00.000Z" },
  },
  ...overrides,
})

async function withTemp(run) {
  const dir = await mkdtemp(join(tmpdir(), "qa-statusline-"))
  try { return await run(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

test("the owner is claude-team for the team config dir and claude-enterprise otherwise", () => {
  assert.equal(ownerFromEnvironment(TEAM_ENV), "claude-team")
  assert.equal(ownerFromEnvironment({ CLAUDE_CONFIG_DIR: "/home/me/.claude-team/" }), "claude-team")
  assert.equal(ownerFromEnvironment(ENTERPRISE_ENV), "claude-enterprise")
  assert.equal(ownerFromEnvironment({}), "claude-enterprise")
})

test("parsing keeps only the window percents and resets, clamps, and refuses bad or missing rate limits", () => {
  const parsed = parseStatuslineInput(sample(), { env: TEAM_ENV, now: NOW })
  assert.equal(parsed.owner, "claude-team")
  assert.deepEqual(parsed.windows, [
    { label: "Session", percent: 42.4, resets_at: "2026-10-29T15:00:00.000Z" },
    { label: "Weekly", percent: 18, resets_at: "2026-11-02T20:00:00.000Z" },
  ])
  assert.equal(parsed.updated_at, new Date(NOW).toISOString())
  assert.equal(parseStatuslineInput(JSON.stringify({ rate_limits: { five_hour: { used_percentage: 250 } } }), { env: TEAM_ENV, now: NOW }).windows[0].percent, 100)
  assert.equal(parseStatuslineInput(JSON.stringify({ rate_limits: { seven_day: { used_percentage: 5 } } }), { env: TEAM_ENV, now: NOW }).windows.length, 1)
  assert.equal(parseStatuslineInput(JSON.stringify({ model: "x" }), { env: TEAM_ENV, now: NOW }), null)
  assert.equal(parseStatuslineInput("{not json", { env: TEAM_ENV, now: NOW }), null)
})

test("recording writes the owner's entry atomically and keeps the other owner's entry", async () => {
  await withTemp(async (dir) => {
    const path = join(dir, "usage-statusline.json")
    await writeFile(path, JSON.stringify({ "claude-enterprise": { windows: [{ label: "Weekly", percent: 9 }], updated_at: "2026-10-28T00:00:00.000Z" } }))
    const parsed = await recordStatusline({ text: sample(), env: TEAM_ENV, path, now: NOW })
    assert.equal(parsed.owner, "claude-team")
    const saved = JSON.parse(await readFile(path, "utf8"))
    assert.equal(saved["claude-team"].windows[0].percent, 42.4)
    assert.equal(saved["claude-enterprise"].windows[0].percent, 9)
    assert.equal(await recordStatusline({ text: "{}", env: TEAM_ENV, path, now: NOW }), null)
    assert.equal(JSON.parse(await readFile(path, "utf8"))["claude-team"].windows[0].percent, 42.4)
  })
})

test("the status line is short, and empty when nothing was recorded", () => {
  assert.equal(statuslineLine(parseStatuslineInput(sample(), { env: TEAM_ENV, now: NOW })), "team Session 42% · Weekly 18%")
  assert.equal(statuslineLine(null), "")
})

test("windows are fresh for six hours, then stale, and missing without an entry", () => {
  const entry = { windows: [{ label: "Session", percent: 42 }], updated_at: new Date(NOW).toISOString() }
  assert.equal(statuslineWindows(entry, { now: NOW + STATUSLINE_MAX_AGE_MS }).state, "fresh")
  assert.equal(statuslineWindows(entry, { now: NOW + STATUSLINE_MAX_AGE_MS + 1 }).state, "stale")
  assert.equal(statuslineWindows(undefined, { now: NOW }).state, "missing")
})

test("fresh windows replace the manual percent for the team; stale windows show nodata; no entry keeps the manual limit", () => {
  const manual = { "claude-team": { percent: 10, updated_at: new Date(NOW).toISOString() } }
  const fresh = { "claude-team": { windows: [{ label: "Session", percent: 42 }], updated_at: new Date(NOW).toISOString() } }
  const stale = { "claude-team": { windows: [{ label: "Session", percent: 42 }], updated_at: new Date(NOW - STATUSLINE_MAX_AGE_MS - 1000).toISOString() } }
  const team = (statusline) => buildUsage({ manual, statusline, now: NOW }).owners.find((owner) => owner.owner === "claude-team")
  assert.equal(team(fresh).limit.percent, 42)
  assert.equal(team(fresh).limit.stale, false)
  assert.equal(team(stale).limit.level, "nodata")
  assert.equal(team(stale).limit.stale, true)
  assert.equal(team({}).limit.percent, 10)
})

test("the enterprise spend cap stays manual, while its statusline windows show", () => {
  const manual = { "claude-enterprise": { spent: 354.77, cap: 400, updated_at: new Date(NOW).toISOString() } }
  const statusline = { "claude-enterprise": { windows: [{ label: "Weekly", percent: 9 }], updated_at: new Date(NOW).toISOString() } }
  const limit = limitEntry(manual["claude-enterprise"], statusline["claude-enterprise"], { now: NOW })
  assert.equal(limit.spent, 354.77)
  assert.equal(limit.cap, 400)
  assert.equal(limit.windows[0].percent, 9)
  assert.equal(limit.percent, Math.round((354.77 / 400) * 100))
})

test("the status line command records the owner from stdin and prints a short line, or nothing on bad input", () => {
  const scriptPath = join(repoRoot, "scripts", "statusline-usage.mjs")
  const runWith = (input, env) => execFileSync(process.execPath, [scriptPath], { input, env: { ...process.env, ...env }, encoding: "utf8" })
  return withTemp(async (dir) => {
    const stateDir = join(dir, "state")
    const out = runWith(sample(), { QA_DASHBOARD_STATE_DIR: stateDir, CLAUDE_CONFIG_DIR: "/home/me/.claude-team" })
    assert.equal(out, "team Session 42% · Weekly 18%\n")
    const saved = JSON.parse(await readFile(join(stateDir, "usage-statusline.json"), "utf8"))
    assert.equal(saved["claude-team"].windows[1].percent, 18)
    assert.equal(runWith("{not json", { QA_DASHBOARD_STATE_DIR: stateDir, CLAUDE_CONFIG_DIR: "/home/me/.claude-team" }), "\n")
  })
})

const NODE = "/node"
const SCRIPT = "/repo/scripts/statusline-usage.mjs"
const MONITOR = "/home/.claude/scripts/claude-code-monitor.sh"

test("the installer is a dry run by default, and --apply backs up before installing", async () => {
  await withTemp(async (dir) => {
    const teamPath = join(dir, "team-settings.json")
    const original = JSON.stringify({ theme: "dark" }, null, 2)
    await writeFile(teamPath, original)
    const logged = []
    const plan = await runInstall({ apply: false, targets: { "claude-team": teamPath }, nodePath: NODE, scriptPath: SCRIPT, log: (line) => logged.push(line) })
    assert.equal(await readFile(teamPath, "utf8"), original)
    assert.match(logged.join("\n"), /Dry run/)
    assert.equal(plan[0].after, '"/node" "/repo/scripts/statusline-usage.mjs"')
    await runInstall({ apply: true, targets: { "claude-team": teamPath }, nodePath: NODE, scriptPath: SCRIPT, now: new Date(NOW), log: () => {} })
    const after = JSON.parse(await readFile(teamPath, "utf8"))
    assert.equal(after.theme, "dark")
    assert.equal(after.statusLine.command, '"/node" "/repo/scripts/statusline-usage.mjs"')
    assert.equal(await readFile(`${teamPath}.bak-2026-10-29T12-00-00-000Z`, "utf8"), original)
  })
})

test("a repeat --apply does nothing: no second wrap, no second backup", async () => {
  await withTemp(async (dir) => {
    const enterprisePath = join(dir, "enterprise-settings.json")
    await writeFile(enterprisePath, JSON.stringify({ statusLine: { type: "command", command: MONITOR } }, null, 2))
    const targets = { "claude-enterprise": enterprisePath }
    const fallbacks = { "claude-enterprise": MONITOR }
    await runInstall({ apply: true, targets, fallbacks, nodePath: NODE, scriptPath: SCRIPT, now: new Date(NOW), log: () => {} })
    const once = await readFile(enterprisePath, "utf8")
    const logged = []
    const plan = await runInstall({ apply: true, targets, fallbacks, nodePath: NODE, scriptPath: SCRIPT, now: new Date(NOW + 1000), log: (line) => logged.push(line) })
    assert.equal(plan[0].action, "already")
    assert.match(logged.join("\n"), /already recording usage/)
    assert.equal(await readFile(enterprisePath, "utf8"), once)
    const backups = (await readdir(dir)).filter((name) => name.includes(".bak-"))
    assert.equal(backups.length, 1)
  })
})

test("an existing Team statusLine is kept inside the wrapper, never overwritten", async () => {
  await withTemp(async (dir) => {
    const teamPath = join(dir, "team-settings.json")
    const existing = "/Users/me/bin/team-status --compact"
    await writeFile(teamPath, JSON.stringify({ statusLine: { type: "command", command: existing } }, null, 2))
    const plan = await runInstall({ apply: true, targets: { "claude-team": teamPath }, nodePath: NODE, scriptPath: SCRIPT, now: new Date(NOW), log: () => {} })
    assert.equal(plan[0].action, "wrap")
    const command = JSON.parse(await readFile(teamPath, "utf8")).statusLine.command
    assert.match(command, /team-status --compact/)
    assert.match(command, /statusline-usage\.mjs/)
    assert.equal(planStatusline({ settings: { statusLine: { command } }, nodePath: NODE, scriptPath: SCRIPT }).action, "already")
  })
})

test("withStatusline changes only the statusLine key", () => {
  assert.deepEqual(withStatusline({ theme: "dark" }, "cmd"), { theme: "dark", statusLine: { type: "command", command: "cmd" } })
})
