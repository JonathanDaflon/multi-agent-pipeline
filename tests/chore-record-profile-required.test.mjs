import test from "node:test"
import assert from "node:assert/strict"
import { parseChoreRecord } from "../src/core/chore-record.mjs"

const record = (extra) => `kind: chore
scope: qa-dashboard
created_at: "2026-10-28T00:00:00Z"
status: queued
blocked:
  waiting_on: null
request: >-
  Synthetic request.
priority_override: null
profile: "opencode"
model: "openai/gpt-6-luna"
${extra}`

test("profile_required is read as a boolean and defaults to false", () => {
  assert.equal(parseChoreRecord(record("profile_required: true   # comment"), "a").profile_required, true)
  assert.equal(parseChoreRecord(record("profile_required: false"), "b").profile_required, false)
  assert.equal(parseChoreRecord(record(""), "c").profile_required, false)
})

test("review_tier is arch only when explicitly set and defaults to normal", () => {
  assert.equal(parseChoreRecord(record("review_tier: arch"), "arch").review_tier, "arch")
  assert.equal(parseChoreRecord(record(""), "normal").review_tier, "normal")
  assert.equal(parseChoreRecord(record("review_tier: typo"), "fallback").review_tier, "normal")
})
