import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { choreReviewer, reviewReason, reviewRound, setChoreStatus } from "../src/chore-status.mjs"
import { nextHelperAction } from "../src/helper-loop.mjs"
import { buildProgressPayload, parseChoreRecord } from "../src/progress-board.mjs"
import { progressItemPresentation, statusLabel } from "../src/progress-view.mjs"

const repo = "/synthetic/qa-dashboard"

function choreYaml(status = "queued", createdAt = "2026-10-27T01:00:00Z") {
  return `kind: chore
created_at: "${createdAt}"
status: ${status}
blocked:
  waiting_on: null
request: Synthetic review round chore
`
}

async function withRoot(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-changes-requested-"))
  try {
    await mkdir(join(root, "chores", "wip"), { recursive: true })
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function addChore(root, slug, status) {
  await mkdir(join(root, "chores", "wip", slug), { recursive: true })
  await writeFile(join(root, "chores", "wip", slug, "chore.yaml"), choreYaml(status))
}

async function record(root, slug) {
  return parseChoreRecord(await readFile(join(root, "chores", "wip", slug, "chore.yaml"), "utf8"), slug)
}

async function events(root) {
  return (await readFile(join(root, "chores", "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
}

function statusEvent(slug, status, agent, from = null, summary = null) {
  return { event_type: "chore_status_changed", item_type: "chore", item_id: slug, from_status: from, status, agent, summary }
}

test("round 1: reviewer requests changes, author reworks and resubmits", async () => {
  await withRoot(async (root) => {
    await addChore(root, "loop", "queued")
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "in_progress", agent: "author" })
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "needs_review", agent: "author" })

    await assert.rejects(setChoreStatus({ repoRoot: root, slug: "loop", status: "changes_requested", agent: "reviewer" }), /requires --reason/)
    await assert.rejects(setChoreStatus({ repoRoot: root, slug: "loop", status: "changes_requested", reason: "x" }), /requires --agent/)
    const requested = await setChoreStatus({ repoRoot: root, slug: "loop", status: "changes_requested", agent: "reviewer", reason: "tests missing" })
    assert.deepEqual([requested.status, requested.round], ["changes_requested", 1])
    assert.equal((await record(root, "loop")).status, "changes_requested")

    const log = await events(root)
    const roundEvent = log.find((event) => event.status === "changes_requested")
    assert.equal(roundEvent.agent, "reviewer")
    assert.equal(roundEvent.summary, "needs_review → changes_requested (round 1): tests missing")
    assert.equal(reviewRound(log, "loop"), 1)
    assert.equal(choreReviewer(log, "loop"), "reviewer")
    assert.equal(reviewReason(log, "loop"), "tests missing")

    const chores = [await record(root, "loop"), parseChoreRecord(choreYaml("queued", "2026-10-27T02:00:00Z"), "later")]
    const rework = nextHelperAction({ agentName: "author", repoRoot: repo, chores, events: log })
    assert.equal(rework.action, "rework")
    assert.deepEqual([rework.slug, rework.round, rework.reviewer, rework.reason], ["loop", 1, "reviewer", "tests missing"])
    assert.match(rework.commands.submit, /set-chore-status\.mjs loop needs_review --agent author$/)
    // The reviewer has nothing to review while the author reworks; it starts new work.
    assert.deepEqual([nextHelperAction({ agentName: "reviewer", repoRoot: repo, chores, events: log }).action], ["start"])

    await assert.rejects(setChoreStatus({ repoRoot: root, slug: "loop", status: "needs_review", agent: "reviewer" }), /only the author \(author\) can resubmit/)
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "needs_review", agent: "author" })
    assert.equal((await record(root, "loop")).status, "needs_review")
  })
})

test("round 2: the same reviewer is preferred, re_review carries the previous reason, then reviewed", async () => {
  await withRoot(async (root) => {
    await addChore(root, "loop", "queued")
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "in_progress", agent: "author" })
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "needs_review", agent: "author" })
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "changes_requested", agent: "reviewer", reason: "tests missing" })
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "needs_review", agent: "author" })

    const log = await events(root)
    const other = parseChoreRecord(choreYaml("needs_review", "2026-10-27T00:30:00Z"), "other")
    const chores = [await record(root, "loop"), other]
    const otherEvents = [...log, statusEvent("other", "needs_review", "someone", "in_progress")]
    const again = nextHelperAction({ agentName: "reviewer", repoRoot: repo, chores, events: otherEvents })
    assert.equal(again.action, "re_review")
    assert.deepEqual([again.slug, again.round, again.previous_reviewer, again.previous_reason], ["loop", 2, "reviewer", "tests missing"])
    assert.match(again.commands.fail, /loop changes_requested --agent reviewer --reason '<short reason>'$/)
    // Another reviewer sees the older chore first but may still review the round-2 one.
    const fresh = nextHelperAction({ agentName: "third", repoRoot: repo, chores, events: otherEvents })
    assert.deepEqual([fresh.action, fresh.slug], ["review", "other"])

    const second = await setChoreStatus({ repoRoot: root, slug: "loop", status: "changes_requested", agent: "reviewer", reason: "one test flaky" })
    assert.equal(second.round, 2)
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "needs_review", agent: "author" })
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "reviewed", agent: "reviewer" })
    assert.equal((await record(root, "loop")).status, "reviewed")
  })
})

test("a third failed review becomes blocked on the task master instead of changes_requested", async () => {
  await withRoot(async (root) => {
    await addChore(root, "loop", "queued")
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "in_progress", agent: "author" })
    for (const reason of ["round one", "round two"]) {
      await setChoreStatus({ repoRoot: root, slug: "loop", status: "needs_review", agent: "author" })
      await setChoreStatus({ repoRoot: root, slug: "loop", status: "changes_requested", agent: "reviewer", reason })
    }
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "needs_review", agent: "author" })
    const third = await setChoreStatus({ repoRoot: root, slug: "loop", status: "changes_requested", agent: "reviewer", reason: "still broken" })
    assert.deepEqual([third.status, third.waiting_on, third.refused, third.round], ["blocked", "task-master", "changes_requested", 3])
    const chore = await record(root, "loop")
    assert.deepEqual([chore.status, chore.waiting_on], ["blocked", "task-master"])
    const log = await events(root)
    assert.equal(reviewRound(log, "loop"), 2)
    assert.match(log.at(-1).summary, /needs_review → blocked: review round 3 refused, max 2 rounds: still broken/)
  })
})

test("the submitter cannot request changes on its own work", async () => {
  await withRoot(async (root) => {
    await addChore(root, "loop", "queued")
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "in_progress", agent: "author" })
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "needs_review", agent: "author" })
    await assert.rejects(setChoreStatus({ repoRoot: root, slug: "loop", status: "changes_requested", agent: "author", reason: "self" }), /cannot review or merge/)
    assert.equal((await record(root, "loop")).status, "needs_review")
    // helper-next never offers the author its own chore for review.
    const log = await events(root)
    const next = nextHelperAction({ agentName: "author", repoRoot: repo, chores: [await record(root, "loop")], events: log })
    assert.equal(next.action, "idle")
  })
})

test("changes_requested chores do not use a parallel slot", () => {
  const chore = (slug, status) => parseChoreRecord(choreYaml(status), slug)
  const log = ["one", "two", "three"].flatMap((slug) => [
    statusEvent(slug, "in_progress", "author"),
    statusEvent(slug, "needs_review", "author", "in_progress"),
    statusEvent(slug, "changes_requested", "reviewer", "needs_review", `needs_review → changes_requested (round 1): fix ${slug}`),
  ])
  const next = nextHelperAction({ agentName: "newcomer", repoRoot: repo, maxParallel: 3,
    chores: [chore("one", "changes_requested"), chore("two", "changes_requested"), chore("three", "changes_requested"), chore("four", "queued")],
    events: log })
  assert.deepEqual([next.action, next.slug], ["start", "four"])
})

test("the board renders changes_requested in the review group with a readable label", () => {
  const chore = parseChoreRecord(choreYaml("changes_requested"), "loop")
  const payload = buildProgressPayload({ chores: [chore], events: [
    statusEvent("loop", "changes_requested", "reviewer", "needs_review", "needs_review → changes_requested (round 1): tests missing"),
  ] })
  const item = payload.items.find((entry) => entry.id === "chore:loop")
  assert.equal(item.status, "changes_requested")
  const presentation = progressItemPresentation(item)
  assert.deepEqual([presentation.statusAccent, presentation.reviewGroup, presentation.dismissOnClick, presentation.showChoreActions],
    ["changes-requested", true, false, false])
  assert.equal(statusLabel(item.status), "changes requested")
  assert.equal(progressItemPresentation({ type: "chore", status: "needs_review" }).reviewGroup, true)
  assert.equal(progressItemPresentation({ type: "chore", status: "in_progress" }).reviewGroup, false)
})
