import test from "node:test"
import assert from "node:assert/strict"
import { choreOwner } from "../src/open-work.mjs"
import { choreResumeOwner } from "../src/chore-status.mjs"
import { choreOwner as loopChoreOwner } from "../src/helper-loop.mjs"

const status = (slug, agent, to, from) => ({
  event_type: "chore_status_changed", item_type: "chore", item_id: slug, agent, source_agent: agent, status: to, from_status: from,
})

test("a task master unblock does not take the chore away from its owner", () => {
  const events = [
    status("fix-it", "chore-team-3", "in_progress", "queued"),
    status("fix-it", "chore-team-3", "needs_review", "in_progress"),
    status("fix-it", "chore-1", "reviewed", "needs_review"),
    status("fix-it", "helper-wake", "blocked", "reviewed"),
    status("fix-it", "task-master", "in_progress", "blocked"),
  ]
  assert.equal(choreOwner(events, "fix-it"), "chore-team-3")
})

test("a merge-gate block set by the reviewer or the watcher does not make them the resume owner", () => {
  const events = [
    status("seats", "chore-2", "in_progress", "queued"),
    status("seats", "chore-2", "needs_review", "in_progress"),
    status("seats", "chore-1", "reviewed", "needs_review"),
    status("seats", "chore-1", "blocked", "reviewed"),
    status("seats", "task-master", "in_progress", "blocked"),
  ]
  assert.equal(choreResumeOwner(events, "seats"), "chore-2")
  assert.equal(choreResumeOwner([...events.slice(0, 3), status("seats", "helper-wake", "blocked", "reviewed")], "seats"), "chore-2")
  assert.equal(choreResumeOwner([status("own", "chore-3", "in_progress", "queued"), status("own", "chore-3", "blocked", "in_progress")], "own"), "chore-3")
  assert.equal(loopChoreOwner(events, "seats"), "chore-2")
  assert.equal(loopChoreOwner([...events.slice(0, 3), status("seats", "helper-wake", "blocked", "reviewed")], "seats"), "chore-2")
})

test("a move back to queued releases the owner", () => {
  const events = [
    status("fix-it", "chore-team-3", "in_progress", "queued"),
    status("fix-it", "task-master", "queued", "in_progress"),
  ]
  assert.equal(choreOwner(events, "fix-it"), null)
})
