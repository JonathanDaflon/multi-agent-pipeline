import assert from "node:assert/strict"
import test from "node:test"
import { buildChoreViews, choreViewFor } from "../src/core/chore-view.mjs"
import { choreReviewer, choreSubmitter, reviewReason, reviewRound } from "../src/chore-status.mjs"
import { choreOwner } from "../src/helper-loop.mjs"

const status = (slug, fields) => ({ event_type: "chore_status_changed", item_id: slug, ...fields })

test("owner follows the last claim, skips the task master, and keeps a block from in_progress", () => {
  const events = [
    status("alpha", { status: "in_progress", agent: "chore-1", from_status: "queued", timestamp: "t1" }),
    status("alpha", { status: "in_progress", agent: "task-master", from_status: "queued", timestamp: "t2" }),
    status("alpha", { status: "blocked", agent: "chore-2", from_status: "in_progress", timestamp: "t3" }),
  ]
  const view = choreViewFor(buildChoreViews(events), "alpha")
  assert.equal(view.owner, "chore-2")
  assert.equal(view.lastUpdate, "t3")
})

test("a work_assigned or helper_started event names the owner when nothing else does", () => {
  const events = [
    { event_type: "work_assigned", work_id: "beta", assigned_agent: "chore-3", timestamp: "t1" },
    { event_type: "helper_started", item_id: "gamma", agent_name: "chore-4", timestamp: "t2" },
  ]
  const views = buildChoreViews(events)
  assert.equal(choreViewFor(views, "beta").owner, "chore-3")
  assert.equal(choreViewFor(views, "gamma").owner, "chore-4")
})

test("open-work owner is cleared by a queued release and excludes only the task master", () => {
  const events = [
    status("delta", { status: "needs_review", agent: "chore-5", from_status: "in_progress", timestamp: "t1" }),
    status("delta", { status: "queued", from_status: "blocked", agent: "task-master", timestamp: "t2" }),
    status("eps", { status: "in_progress", agent: "task-master", from_status: "queued", timestamp: "t3" }),
  ]
  const views = buildChoreViews(events)
  assert.equal(choreViewFor(views, "delta").openOwner, null)
  assert.equal(choreViewFor(views, "delta").openOwnerIndex, 0)
  assert.equal(choreViewFor(views, "eps").openOwner, null)
  assert.equal(choreViewFor(views, "eps").openOwnerIndex, -1)
})

test("submitter is the last agent to send the chore to review", () => {
  const events = [
    status("zeta", { status: "needs_review", agent: "chore-1", timestamp: "t1" }),
    status("zeta", { status: "needs_review", agent: "chore-2", timestamp: "t2" }),
  ]
  assert.equal(choreViewFor(buildChoreViews(events), "zeta").submitter, "chore-2")
  assert.equal(choreSubmitter(events, "zeta"), "chore-2")
})

test("review round, reviewer and reason come from the latest changes_requested", () => {
  const events = [
    status("eta", { status: "changes_requested", agent: "chore-7", summary: "changes_requested (round 1): Tests missing" }),
    status("eta", { status: "changes_requested", agent: "chore-8", summary: "changes_requested (round 2): Clamp the interval" }),
  ]
  const view = choreViewFor(buildChoreViews(events), "eta")
  assert.equal(view.round, 2)
  assert.equal(view.reviewer, "chore-8")
  assert.equal(view.reason, "Clamp the interval")
  assert.equal(reviewRound(events, "eta"), 2)
  assert.equal(choreReviewer(events, "eta"), "chore-8")
  assert.equal(reviewReason(events, "eta"), "Clamp the interval")
})

test("title and worktree mode come from the latest event that carries them, and missing facts are null", () => {
  const events = [
    { event_type: "progress", item_id: "theta", title: "First title", worktree_mode: "baseline", timestamp: "t1" },
    { event_type: "progress", item_id: "theta", title: "Second title", timestamp: "t2" },
  ]
  const view = choreViewFor(buildChoreViews(events), "theta")
  assert.equal(view.title, "Second title")
  assert.equal(view.worktreeMode, "baseline")
  const empty = choreViewFor(buildChoreViews(events), "unknown")
  assert.equal(empty.owner, null)
  assert.equal(empty.submitter, null)
  assert.equal(empty.round, 0)
  assert.equal(empty.lastUpdate, null)
})

test("the helper-loop owner helper reads the same single-pass view", () => {
  const events = [status("iota", { status: "in_progress", agent: "chore-9", from_status: "queued", timestamp: "t1" })]
  assert.equal(choreOwner(events, "iota"), "chore-9")
  assert.equal(choreViewFor(buildChoreViews(events), "iota").owner, "chore-9")
})
