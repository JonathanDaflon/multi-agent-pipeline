import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { nextHelperAction } from "../src/helper-loop.mjs"
import { parseChoreRecord } from "../src/core/chore-record.mjs"

const repoRoot = "/synthetic/qa-dashboard"
const helperNext = fileURLToPath(new URL("../scripts/helper-next.mjs", import.meta.url))

const chore = (slug, status, createdAt = "2026-10-27T01:00:00Z") => parseChoreRecord([
  "kind: chore",
  "scope: qa-dashboard",
  `created_at: "${createdAt}"`,
  `status: ${status}`,
  `request: Synthetic ${slug}`,
].join("\n"), slug)

const statusEvent = (slug, status, agent) => ({
  event_type: "chore_status_changed", item_type: "chore", item_id: slug, status, agent, from_status: "in_progress",
  timestamp: "2026-10-29T10:00:00Z",
})

test("--reviewer offers a review of someone else's submission", () => {
  const action = nextHelperAction({
    agentName: "chore-2", repoRoot, reviewerOnly: true,
    chores: [chore("theirs", "needs_review")],
    events: [statusEvent("theirs", "needs_review", "chore-1")],
  })
  assert.equal(action.action, "review")
  assert.equal(action.slug, "theirs")
})

test("--reviewer never offers the reviewer its own submission", () => {
  const action = nextHelperAction({
    agentName: "chore-1", repoRoot, reviewerOnly: true,
    chores: [chore("mine", "needs_review")],
    events: [statusEvent("mine", "needs_review", "chore-1")],
  })
  assert.deepEqual(action, { action: "idle", reason: "no reviews waiting" })
})

test("--reviewer never starts, resumes or claims work", () => {
  const action = nextHelperAction({
    agentName: "chore-1", repoRoot, reviewerOnly: true,
    chores: [chore("queued-one", "queued"), chore("mine", "in_progress")],
    events: [statusEvent("mine", "in_progress", "chore-1")],
  })
  assert.deepEqual(action, { action: "idle", reason: "no reviews waiting" })
})

test("without --reviewer the same helper still gets its start and resume actions", () => {
  const args = {
    agentName: "chore-1", repoRoot,
    chores: [chore("queued-one", "queued"), chore("mine", "in_progress")],
    events: [statusEvent("mine", "in_progress", "chore-1")],
  }
  assert.notEqual(nextHelperAction(args).action, "idle")
  assert.equal(nextHelperAction({ ...args, reviewerOnly: false }).action, "resume")
})

test("the CLI refuses an unknown flag before any seat check", () => {
  for (const args of [["--reviewer"], ["chore-1", "--bogus"], ["chore-1", "extra"]]) {
    assert.throws(() => execFileSync(process.execPath, [helperNext, ...args], { stdio: "pipe" }), (error) => error.status === 2)
  }
})
