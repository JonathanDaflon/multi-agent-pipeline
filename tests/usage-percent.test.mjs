import assert from "node:assert/strict"
import test from "node:test"
import { buildUsage, normalizeLimit, remainingPercent } from "../src/usage.mjs"

const NOW = Date.parse("2026-10-29T12:00:00Z")
const FRESH = new Date(NOW - 60_000).toISOString()

test("percent math: remaining is the share left, clamped to 0 to 100", () => {
  assert.equal(remainingPercent(0), 100)
  assert.equal(remainingPercent(18), 82)
  assert.equal(remainingPercent(89), 11)
  assert.equal(remainingPercent(100), 0)
  assert.equal(remainingPercent(140), 0)
  assert.equal(remainingPercent(-5), 100)
  assert.equal(remainingPercent(NaN), null)
})

test("a spend limit gives used percent from spent over cap, and the pill shows what is left", () => {
  const limit = normalizeLimit({ spent: 354.77, cap: 400, updated_at: FRESH }, { now: NOW })
  assert.equal(limit.percent, 89)
  const owner = buildUsage({ now: NOW, manual: { "claude-enterprise": { spent: 354.77, cap: 400, updated_at: FRESH } } }).owners[1]
  assert.equal(owner.text, "11% left · $355/$400")
  assert.equal(owner.remaining, 11)
  assert.equal(owner.state, "warn")
})

test("window percents show the share left and set the bar to it", () => {
  const usage = buildUsage({ now: NOW, manual: { "claude-team": { windows: [{ label: "Session", percent: 15 }], updated_at: FRESH } } })
  assert.equal(usage.owners[0].text, "85% left")
  assert.equal(usage.owners[0].remaining, 85)
  assert.equal(usage.owners[0].state, "ok")
})

test("a missing limit is an explicit limit-not-set state, never a made-up percent", () => {
  const usage = buildUsage({ now: NOW, local: { "claude-team": { todayTokens: 1_000_000, weekTokens: 2_000_000 } }, manual: {} })
  const team = usage.owners[0]
  assert.equal(team.text, "limit not set")
  assert.equal(team.remaining, null)
  assert.equal(team.state, "nodata")
  assert.doesNotMatch(JSON.stringify(usage), /NaN|undefined/)
})

test("a zero limit is treated as no limit, so no division by zero reaches the pill", () => {
  const usage = buildUsage({ now: NOW, manual: { "claude-enterprise": { spent: 10, cap: 0, updated_at: FRESH } } })
  const enterprise = usage.owners[1]
  assert.equal(enterprise.text, "limit not set")
  assert.equal(enterprise.remaining, null)
  assert.doesNotMatch(JSON.stringify(usage), /NaN|Infinity/)
})

test("a zero window percent means nothing used, so the full share is left", () => {
  const usage = buildUsage({ now: NOW, manual: { "claude-team": { windows: [{ label: "Session", percent: 0 }], updated_at: FRESH } } })
  assert.equal(usage.owners[0].text, "100% left")
  assert.equal(usage.owners[0].remaining, 100)
})

test("a Claude owner with no limit says limit not set even when a cost value exists", () => {
  const usage = buildUsage({ now: NOW, local: { "claude-team": { todayCost: 1.5, weekCost: 4, todayTokens: 10, weekTokens: 20 } }, manual: {} })
  assert.equal(usage.owners[0].text, "limit not set")
  assert.match(usage.owners[0].tooltip, /Cost today \$1\.50/)
})
