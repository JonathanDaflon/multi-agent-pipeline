import assert from "node:assert/strict"
import test from "node:test"
import {
  LOCAL_TASK_STATUSES,
  UNIT_STAGES,
  deriveTaskStatus,
  expectedTrackerStatus,
  loadStatusMap,
  nextTrackerMove,
  syncState,
  validateStatusMap,
} from "../src/core/status-map.mjs"
import { TASK_BOARD_STAGES, TASK_PROGRESS_STAGES } from "../src/task-stages.mjs"

const map = {
  statuses: [
    { local: "working", tracker_status: "In Progress", mode: "auto" },
    { local: "pr_open", tracker_status: "In Review", mode: "auto" },
    { local: "ci_checks", tracker_status: "In Review", mode: "auto" },
    { local: "merged", tracker_status: "Merged", mode: "auto" },
    { local: "published", tracker_status: "Done", mode: "approval" },
    { local: "coderabbit", tracker_status: null, mode: "auto" },
  ],
}

test("status lists cover the stages the code uses", () => {
  for (const stage of TASK_PROGRESS_STAGES.filter((s) => s !== "blocked")) assert.ok(LOCAL_TASK_STATUSES.includes(stage), stage)
  assert.deepEqual(LOCAL_TASK_STATUSES.filter((s) => TASK_BOARD_STAGES.includes(s)), [...TASK_BOARD_STAGES])
  assert.ok(TASK_BOARD_STAGES.includes("approved"))
})

test("derive: earliest unit stage holds the task", () => {
  assert.equal(deriveTaskStatus([{ stage: "merged" }, { stage: "ci_checks" }, { stage: "human_review" }]), "ci_checks")
  assert.equal(deriveTaskStatus(["merged", "merged"]), "merged")
  assert.equal(deriveTaskStatus(["merged", "working"]), "working")
})

test("derive: empty is working", () => {
  assert.equal(deriveTaskStatus([]), "working")
  assert.equal(deriveTaskStatus(undefined), "working")
})

test("derive: failing unit goes back to working", () => {
  assert.equal(deriveTaskStatus([{ stage: "merged" }, { stage: "human_review", failing: true }]), "working")
})

test("derive: unknown stage throws", () => {
  assert.throws(() => deriveTaskStatus([{ stage: "nope" }]), /unknown unit stage/)
  assert.ok(UNIT_STAGES.every((s) => LOCAL_TASK_STATUSES.includes(s)))
})

test("expected move", () => {
  assert.deepEqual(expectedTrackerStatus("published", map), { tracker_status: "Done", mode: "approval", allowed_backwards: false })
  assert.equal(expectedTrackerStatus("folder_review", map).tracker_status, null)
})

test("next move is idempotent and never backwards", () => {
  assert.equal(nextTrackerMove("pr_open", "In Review", map), null)
  assert.equal(nextTrackerMove("pr_open", "Merged", map), null)
  assert.deepEqual(nextTrackerMove("pr_open", "In Progress", map), { to: "In Review", mode: "auto" })
  assert.deepEqual(nextTrackerMove("published", "Merged", map), { to: "Done", mode: "approval" })
  assert.equal(nextTrackerMove("coderabbit", "In Progress", map), null)
  assert.equal(nextTrackerMove("pr_open", "Weird", map), null)
})

test("syncState returns all four results", () => {
  assert.equal(syncState("pr_open", "In Review", map), "in_sync")
  assert.equal(syncState("pr_open", "In Progress", map), "lagging")
  assert.equal(syncState("published", "In Progress", map), "lagging")
  assert.equal(syncState("pr_open", "Merged", map), "diverged")
  assert.equal(syncState("merged", "In Progress", map), "diverged")
  assert.equal(syncState("pr_open", "Unknown", map), "diverged")
  assert.equal(syncState("coderabbit", "In Review", map), "unmapped")
  assert.equal(syncState("pr_open", null, map), "unmapped")
})

test("validate rejects unknown local statuses, duplicates and bad modes", () => {
  assert.throws(() => validateStatusMap({ statuses: [{ local: "nope", tracker_status: null, mode: "auto" }] }), /unknown local status/)
  const dup = { local: "working", tracker_status: null, mode: "auto" }
  assert.throws(() => validateStatusMap({ statuses: [dup, { ...dup }] }), /duplicate local status/)
  assert.throws(() => validateStatusMap({ statuses: [{ ...dup, mode: "manual" }] }), /invalid mode/)
  assert.throws(() => validateStatusMap({ statuses: [{ ...dup, tracker_status: "" }] }), /invalid tracker_status/)
  assert.throws(() => validateStatusMap({}), /statuses list/)
})

test("the tracked map loads and is fully unmapped", async () => {
  const loaded = await loadStatusMap()
  assert.equal(loaded.statuses.length, LOCAL_TASK_STATUSES.length)
  assert.equal(syncState("working", "In Progress", loaded), "unmapped")
})
