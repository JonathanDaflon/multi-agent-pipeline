import assert from "node:assert/strict"
import test from "node:test"
import { progressCounts, progressCountsMarkup, progressItemPresentation, progressTone, sortProgressItems, statusLabel } from "../src/progress-view.mjs"

test("counts open work by type, omits done items, and keeps review counts per type", () => {
  const counts = progressCounts([
    { id: "task-review", type: "task", status: "needs_review" },
    { id: "task-changes", type: "task", status: "changes_requested" },
    { id: "task-active", type: "task", status: "working" },
    { id: "task-open", type: "task", status: "To do" },
    { id: "task-done", type: "task", status: "merge_ready" },
    { id: "ask-open", type: "ask", status: "open" },
    { id: "ask-done", type: "ask", status: "done" },
    { id: "chore-queued", type: "chore", status: "queued" },
    { id: "chore-blocked", type: "chore", status: "blocked" },
    { id: "chore-done", type: "chore", status: "done" },
  ])

  assert.deepEqual(counts.task, {
    total: 4, in_review: 2, review: 1, changes_requested: 1, in_progress: 1, blocked: 0, open: 1, queued: 0,
  })
  assert.deepEqual(counts.ask, {
    total: 1, in_review: 0, review: 0, changes_requested: 0, in_progress: 0, blocked: 0, open: 1, queued: 0,
  })
  assert.deepEqual(counts.chore, {
    total: 2, in_review: 0, review: 0, changes_requested: 0, in_progress: 0, blocked: 1, open: 0, queued: 1,
  })
})

test("renders one tinted pill per type with the in-review count after a dot", () => {
  const counts = progressCounts([
    { id: "task-review", type: "task", status: "needs_review" },
    { id: "task-changes", type: "task", status: "changes_requested" },
    { id: "ask-open", type: "ask", status: "open" },
  ])
  const markup = progressCountsMarkup(counts)
  assert.equal(markup.match(/progress-type-pill/g).length, 3)
  assert.doesNotMatch(markup, /progress-count-state/)
  assert.match(markup, /progress-type-pill state-pill tone-review[^>]*>[^<]*<span class="progress-type-label">Tasks<\/span><strong>2<\/strong> · 2 in review<\/span>/)
  assert.match(markup, /Tasks: 2; 2 in review, including 1 changes requested/)
  const askPill = markup.slice(markup.indexOf('aria-label="Asks:'), markup.indexOf('aria-label="Chores:'))
  assert.match(askPill, /Asks: 1/)
  assert.match(askPill, /tone-queued/)
  assert.doesNotMatch(askPill, /in review/)
})

test("tints the type pill by the most urgent state: review, then in progress, then grey", () => {
  const progress = progressCountsMarkup(progressCounts([{ id: "chore-active", type: "chore", status: "in_progress" }]))
  assert.match(progress, /tone-progress[^>]*>[^<]*<span class="progress-type-label">Chores<\/span><strong>1<\/strong><\/span>/)
  const idle = progressCountsMarkup(progressCounts([{ id: "chore-queued", type: "chore", status: "queued" }]))
  assert.match(idle, /tone-queued/)
  assert.doesNotMatch(idle, / · /)
})

test("maps linked work to the same state tone used by the type pills", () => {
  assert.equal(progressTone({ type: "chore", status: "needs_review" }), "review")
  assert.equal(progressTone({ type: "chore", status: "changes_requested" }), "changes-requested")
  assert.equal(progressTone({ type: "chore", status: "in_progress" }), "progress")
  assert.equal(progressTone({ type: "chore", status: "blocked" }), "blocked")
  assert.equal(progressTone({ type: "chore", status: "queued" }), "queued")
})

test("chore presentation uses group, label and color metadata from the API", () => {
  const states = {
    groups: { queued: "active", needs_review: "review", done: "final" },
    labels: { queued: "waiting", needs_review: "review requested", done: "complete" },
    colors: { queued: "#123456", needs_review: "#654321", done: "#abcdef" },
    tone_colors: { queued: "#123456", review: "#654321" },
  }
  const items = [
    { id: "queued", type: "chore", status: "queued" },
    { id: "review", type: "chore", status: "needs_review" },
    { id: "done", type: "chore", status: "done" },
  ]
  const counts = progressCounts(items, states)
  const reviewPresentation = progressItemPresentation(items[1], states)

  assert.equal(counts.chore.total, 2)
  assert.equal(statusLabel("needs_review", states, "chore"), "review requested")
  assert.equal(reviewPresentation.reviewGroup, true)
  assert.equal(reviewPresentation.color, "#654321")
  assert.equal(progressTone(items[0], states), "queued")
  assert.equal(sortProgressItems(items, states)[0].id, "done")
  assert.match(progressCountsMarkup(counts, states), /style="--pill-tone:#654321"/)
})

test("approved tasks remain open and use the in-progress tone until the PR opens", () => {
  assert.equal(progressTone({ type: "task", status: "approved" }), "progress")
})

test("sorts done, review, in-progress, and open groups while keeping overrides within each group", () => {
  const items = [
    { id: "open", type: "task", status: "open" },
    { id: "open-priority", type: "task", status: "open", priority_override: true },
    { id: "active", type: "chore", status: "in_progress" },
    { id: "review-priority", type: "chore", status: "needs_review", priority_override: true },
    { id: "done", type: "ask", status: "done" },
    { id: "done-priority", type: "ask", status: "done", priority_override: true },
    { id: "review", type: "task", status: "folder_review" },
    { id: "active-priority", type: "chore", status: "working", priority_override: true },
  ]

  assert.deepEqual(sortProgressItems(items).map((item) => item.id), [
    "done-priority", "done", "review-priority", "review", "active-priority", "active", "open-priority", "open",
  ])
})
