import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  buildUsage, collectUsage, createUsageRunner, normalizeLimit, readClaudeTokens, readManualLimits, readOpenCodeCost,
  readUsage, setManualLimit, usageLevel, usagePaths,
} from "../src/usage.mjs"

const NOW = Date.parse("2026-10-27T15:00:00Z")
const line = (at, requestId, input, output, extra = {}) =>
  JSON.stringify({ timestamp: at, requestId, message: { content: "SECRET TEXT", usage: { input_tokens: input, output_tokens: output, ...extra } } })

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "usage-"))
  return { dir, done: () => rm(dir, { recursive: true, force: true }) }
}

test("usageLevel thresholds", () => {
  assert.equal(usageLevel(10), "ok")
  assert.equal(usageLevel(70), "warn")
  assert.equal(usageLevel(89), "warn")
  assert.equal(usageLevel(90), "critical")
  assert.equal(usageLevel(undefined), "nodata")
})

test("readClaudeTokens sums today and week, dedupes requests, ignores junk", async () => {
  const { dir, done } = await fixture()
  try {
    const project = join(dir, "projects", "p1")
    await mkdir(project, { recursive: true })
    const today = new Date(NOW - 60_000).toISOString()
    const old = new Date(NOW - 3 * 86_400_000).toISOString()
    const ancient = new Date(NOW - 20 * 86_400_000).toISOString()
    await writeFile(join(project, "a.jsonl"), [
      line(today, "r1", 10, 5),
      line(today, "r1", 10, 8), // streamed duplicate: last wins
      line(old, "r2", 100, 0, { cache_read_input_tokens: 50 }),
      line(ancient, "r3", 999, 999),
      "not json",
      '{"input_tokens": broken',
      "",
    ].join("\n"))
    await writeFile(join(project, "notes.txt"), line(today, "r9", 1, 1))
    const result = await readClaudeTokens(dir, { now: NOW })
    assert.deepEqual(result, { todayTokens: 18, weekTokens: 168 })
    assert.ok(!JSON.stringify(result).includes("SECRET"))
  } finally { await done() }
})

test("readClaudeTokens returns null for a missing config dir", async () => {
  assert.equal(await readClaudeTokens("/nonexistent/qa-usage", { now: NOW }), null)
})

test("readOpenCodeCost parses sqlite output and survives failures", async () => {
  const { dir, done } = await fixture()
  try {
    const db = join(dir, "opencode.db")
    await writeFile(db, "")
    const ok = await readOpenCodeCost(db, { now: NOW, run: async () => ({ stdout: "0.5|2.25|1000|9000\n" }) })
    assert.deepEqual(ok, { todayCost: 0.5, weekCost: 2.25, todayTokens: 1000, weekTokens: 9000 })
    assert.equal(await readOpenCodeCost(db, { now: NOW, run: async () => { throw new Error("no sqlite3") } }), null)
    assert.equal(await readOpenCodeCost(db, { now: NOW, run: async () => ({ stdout: "garbage" }) }), null)
    assert.equal(await readOpenCodeCost(join(dir, "missing.db"), { now: NOW }), null)
  } finally { await done() }
})

test("normalizeLimit derives percent, level and staleness", () => {
  const fresh = new Date(NOW - 3_600_000).toISOString()
  const enterprise = normalizeLimit({ spent: 354.77, cap: 400, updated_at: fresh, resets_at: "Sat 31 Oct" }, { now: NOW })
  assert.equal(enterprise.percent, 89)
  assert.equal(enterprise.level, "warn")
  const team = normalizeLimit({ windows: [{ label: "Session", percent: 15 }, { label: "Weekly", percent: 18 }, { label: "bad" }], updated_at: fresh }, { now: NOW })
  assert.equal(team.percent, 18)
  assert.equal(team.windows.length, 2)
  assert.equal(team.level, "ok")
  const stale = normalizeLimit({ percent: 95, updated_at: new Date(NOW - 25 * 3_600_000).toISOString() }, { now: NOW })
  assert.equal(stale.stale, true)
  assert.equal(stale.level, "nodata")
  assert.equal(normalizeLimit({ percent: 50 }, { now: NOW }).stale, true)
  assert.equal(normalizeLimit(null), null)
  assert.equal(normalizeLimit({ windows: [] }), null)
})

test("buildUsage shows pill text, no-data state and partial data", () => {
  const fresh = new Date(NOW - 60_000).toISOString()
  const usage = buildUsage({
    now: NOW,
    local: { "claude-team": { todayTokens: 1500, weekTokens: 2_500_000 }, opencode: { todayCost: 0.5, weekCost: 2, todayTokens: 1, weekTokens: 2 } },
    manual: { "claude-enterprise": { spent: 354.77, cap: 400, updated_at: fresh } },
  })
  const by = Object.fromEntries(usage.owners.map((owner) => [owner.owner, owner]))
  assert.equal(by["claude-team"].state, "nodata")
  assert.equal(by["claude-team"].text, "limit not set")
  assert.match(by["claude-team"].tooltip, /Tokens today 2k, week 2\.5M/)
  assert.match(by["claude-team"].tooltip, /collect-usage\.mjs --set claude-team/)
  assert.equal(by["claude-enterprise"].text, "11% left · $355/$400")
  assert.equal(by["claude-enterprise"].state, "warn")
  assert.equal(by.opencode.text, "est. $0.50 today")
  assert.deepEqual(buildUsage({ now: NOW }).owners.map((owner) => owner.text), ["limit not set", "limit not set", "opencode no data"])
  assert.match(buildUsage({ now: NOW }).owners[0].tooltip, /collect-usage\.mjs --set claude-team/)
  assert.match(buildUsage({ now: NOW }).owners[0].tooltip, /usage-manual\.json/)
  assert.match(buildUsage({ now: NOW }).owners[1].tooltip, /collect-usage\.mjs --set claude-enterprise/)
})

test("Claude pills show local tokens when plan limits are missing", () => {
  const usage = buildUsage({
    now: NOW,
    local: {
      "claude-team": { todayTokens: 1400, weekTokens: 50_000 },
      "claude-enterprise": { todayTokens: 0, weekTokens: 25_000 },
    },
  })
  assert.deepEqual(usage.owners.slice(0, 2).map((owner) => owner.text), ["limit not set", "limit not set"])
  assert.deepEqual(usage.owners.slice(0, 2).map((owner) => owner.state), ["nodata", "nodata"])
})

test("collectUsage, setManualLimit and readUsage work end to end with synthetic files", async () => {
  const { dir, done } = await fixture()
  try {
    const stateDir = join(dir, "state")
    const teamDir = join(dir, "team")
    await mkdir(join(teamDir, "projects", "p"), { recursive: true })
    await writeFile(join(teamDir, "projects", "p", "s.jsonl"), line(new Date(NOW - 1000).toISOString(), "r1", 7, 3))
    const sources = {
      "claude-team": { configDir: teamDir },
      "claude-enterprise": { configDir: join(dir, "missing") },
      opencode: { dbPath: join(dir, "missing.db") },
    }
    await collectUsage({ stateDir, sources, now: NOW })
    const paths = usagePaths(stateDir)
    await setManualLimit(paths.manual, "claude-team", { windows: [{ label: "Session", percent: 15, resets_at: "22:40" }] }, { now: NOW })
    const usage = await readUsage({ stateDir, now: NOW })
    assert.equal(usage.owners[0].text, "85% left")
    assert.equal(usage.owners[0].local.todayTokens, 10)
    assert.equal(usage.owners[1].state, "nodata")
    assert.deepEqual(await readManualLimits(join(dir, "nope.json")), {})
    await assert.rejects(setManualLimit(paths.manual, "someone", {}), /unknown owner/)
  } finally { await done() }
})

test("runner never overlaps, honors the busy guard and floors the interval", async () => {
  let calls = 0
  let release
  const runner = createUsageRunner({
    intervalMs: 1000,
    collect: () => new Promise((resolve) => { calls++; release = resolve }),
  })
  assert.equal(runner.interval, 5 * 60_000)
  const first = runner.tick()
  assert.equal(await runner.tick(), false)
  release()
  assert.equal(await first, true)
  assert.equal(calls, 1)
  const busy = createUsageRunner({ collect: async () => { calls++ }, busy: () => true })
  assert.equal(await busy.tick(), false)
  assert.equal(calls, 1)
})

test("claude pills show limit not set, and the token counts stay in the tooltip", () => {
  const usage = buildUsage({
    now: NOW,
    local: { "claude-team": { todayTokens: 710_000_000, weekTokens: 822_000_000 } },
  })
  assert.equal(usage.owners[0].text, "limit not set")
  assert.match(usage.owners[0].tooltip, /Tokens today 710M, week 822M/)
  const small = buildUsage({ now: NOW, local: { "claude-team": { todayTokens: 1_400_000 } } })
  assert.equal(small.owners[0].text, "limit not set")
})
