import test from "node:test"
import assert from "node:assert/strict"
import { taskIdsFrom, linkPrsToTasks, routerStats, sourceFreshness, suggestStage } from "../src/work-layer.mjs"

test("task ids are read from a hash reference, lower-cased, once each", () => {
  assert.deepEqual(taskIdsFrom("docs(x): map combos #86BCNR3ER and #86bctg468 #86bcnr3er"), ["86bcnr3er", "86bctg468"])
  assert.deepEqual(taskIdsFrom("no id here #12"), [])
})

test("PRs link to known task folders only and carry a normalized state", () => {
  const { prs, byTask } = linkPrsToTasks([
    { number: 1, repository: "r", url: "u1", title: "feat: a #86bcnr3er", state: "OPEN", isDraft: true, updatedAt: "2026-10-28T10:00:00Z" },
    { number: 2, repository: "r", url: "u2", title: "fix: b #86bctg468", state: "MERGED" },
    { number: 3, repository: "r", url: "u3", title: "chore: c #unknown1", state: "OPEN" },
  ], ["86bcnr3er", "86bctg468"])
  assert.deepEqual(prs.map((pr) => [pr.number, pr.state, pr.task_id]), [[1, "draft", "86bcnr3er"], [2, "merged", "86bctg468"], [3, "open", null]])
  assert.deepEqual([...byTask.keys()], ["86bcnr3er", "86bctg468"])
})

test("the suggested stage follows the PRs and never goes backwards", () => {
  assert.deepEqual(suggestStage("working", [{ state: "draft" }]), { suggested: "pr_open", mismatch: true })
  assert.deepEqual(suggestStage("pr_open", [{ state: "open" }]), { suggested: "pr_open", mismatch: false })
  assert.deepEqual(suggestStage("human_review", [{ state: "merged" }]), { suggested: "merged", mismatch: true })
  assert.deepEqual(suggestStage("merged", [{ state: "merged" }]), { suggested: "merged", mismatch: false })
  assert.deepEqual(suggestStage("published", [{ state: "merged" }, { state: "merged" }]), { suggested: "merged", mismatch: false })
  assert.deepEqual(suggestStage("working", []), { suggested: null, mismatch: false })
})

test("source freshness is ok within 2.5 intervals, stale after, error when the last error is newest", () => {
  const now = Date.parse("2026-10-28T12:00:00Z")
  const base = { name: "workday", interval_ms: 180_000 }
  assert.equal(sourceFreshness({ ...base, last_ok_at: "2026-10-28T11:57:00Z" }, now).state, "ok")
  assert.equal(sourceFreshness({ ...base, last_ok_at: "2026-10-28T11:40:00Z" }, now).state, "stale")
  assert.equal(sourceFreshness({ ...base, last_ok_at: "2026-10-28T11:59:00Z", last_error: "boom", last_error_at: "2026-10-28T11:59:30Z" }, now).state, "error")
  assert.equal(sourceFreshness({ ...base, last_ok_at: "2026-10-28T11:59:30Z", last_error: "old", last_error_at: "2026-10-28T11:00:00Z" }, now).state, "ok")
  assert.equal(sourceFreshness({ ...base }, now).state, "nodata")
})

test("router stats count deliveries and failures in the last hour", () => {
  const now = Date.parse("2026-10-28T12:00:00Z")
  const log = [
    { timestamp: "2026-10-28T11:30:00Z", event: "router_delivery_sent" },
    { timestamp: "2026-10-28T11:45:00Z", event: "router_delivery_failed" },
    { timestamp: "2026-10-28T09:00:00Z", event: "router_delivery_sent" },
    { timestamp: "2026-10-28T11:50:00Z", event: "helper_prompted" },
  ]
  assert.deepEqual(routerStats([], log, now), { deliveries_last_hour: 1, failures_last_hour: 1, last_delivery_at: "2026-10-28T11:30:00Z" })
})
