import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { setChoreStatus } from "../src/chore-status.mjs"
import { nextHelperAction, recordedAgentProfile } from "../src/helper-loop.mjs"
import { parseChoreRecord } from "../src/progress-board.mjs"
import { appendProgressEvent } from "../src/progress-events.mjs"

const repoRoot = new URL("..", import.meta.url).pathname

function choreYaml({ status = "queued", createdAt = "2026-10-27T01:00:00Z", reviewTier = "normal" } = {}) {
  return `kind: chore
created_at: "${createdAt}"
status: ${status}
blocked:
  waiting_on: null
request: Synthetic helper loop chore
review_tier: ${reviewTier}
`
}

async function withRoot(run, { git = false, checks = { check: "node -e 0", test: "node -e 0" } } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "qa-helper-loop-"))
  const root = join(parent, "qa-dashboard")
  await mkdir(join(root, "chores", "wip"), { recursive: true })
  const gitRun = (args, cwd = root) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  try {
    if (git) {
      await writeFile(join(root, ".gitignore"), "chores/events.jsonl\nchores/.merge.lock\n")
      await writeFile(join(root, "package.json"), JSON.stringify({ name: "synthetic", private: true, scripts: checks }))
      await writeFile(join(root, "tracked.txt"), "base\n")
      gitRun(["init", "-q"])
      gitRun(["config", "user.name", "Test Worker"])
      gitRun(["config", "user.email", "test@example.test"])
      gitRun(["add", "."])
      gitRun(["commit", "-qm", "temporary test baseline"])
    }
    await run({ parent, root, git: gitRun })
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}

async function addChore(root, slug, options) {
  await mkdir(join(root, "chores", "wip", slug), { recursive: true })
  await writeFile(join(root, "chores", "wip", slug, "chore.yaml"), choreYaml(options))
}

async function choreStatus(root, slug) {
  return parseChoreRecord(await readFile(join(root, "chores", "wip", slug, "chore.yaml"), "utf8"), slug)
}

function statusEvent(slug, status, agent, from = null) {
  return { event_type: "chore_status_changed", item_type: "chore", item_id: slug, from_status: from, status, agent }
}

test("status machine walks queued to done and never lets the submitter review", async () => {
  await withRoot(async ({ root }) => {
    await addChore(root, "loop")
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "in_progress", agent: "helper-a" })
    await assert.rejects(setChoreStatus({ repoRoot: root, slug: "loop", status: "needs_review" }), /requires --agent/)
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "needs_review", agent: "helper-a" })
    await assert.rejects(setChoreStatus({ repoRoot: root, slug: "loop", status: "reviewed", agent: "helper-a" }), /cannot review or merge/)
    await assert.rejects(setChoreStatus({ repoRoot: root, slug: "loop", status: "in_progress", agent: "helper-b" }), /requires --reason/)
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "in_progress", agent: "helper-b", reason: "tests fail" })
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "needs_review", agent: "helper-a" })
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "reviewed", agent: "helper-b" })
    await assert.rejects(setChoreStatus({ repoRoot: root, slug: "loop", status: "done", agent: "helper-a" }), /cannot review or merge/)
    await setChoreStatus({ repoRoot: root, slug: "loop", status: "done", agent: "helper-c" })
    assert.equal((await choreStatus(root, "loop")).status, "done")

    const events = (await readFile(join(root, "chores", "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    const submission = events.find((event) => event.status === "needs_review")
    assert.equal(submission.agent, "helper-a")
    assert.equal(submission.source_agent, "helper-a")
    assert.match(events.find((event) => event.from_status === "needs_review" && event.status === "in_progress").summary, /tests fail/)

    await addChore(root, "stuck", { status: "reviewed" })
    await setChoreStatus({ repoRoot: root, slug: "stuck", status: "blocked", waitingOn: "task-master" })
    await addChore(root, "dropped", { status: "needs_review" })
    await setChoreStatus({ repoRoot: root, slug: "dropped", status: "cancelled" })
    await assert.rejects(setChoreStatus({ repoRoot: root, slug: "dropped", status: "blocked", waitingOn: "user" }), /transition not allowed/)
  })
})

test("a blocker can clear back to the review group, and blocked cannot jump to done", async () => {
  await withRoot(async ({ root }) => {
    await addChore(root, "merge-blocked", { status: "reviewed" })
    await setChoreStatus({ repoRoot: root, slug: "merge-blocked", status: "blocked", waitingOn: "task-master" })
    await setChoreStatus({ repoRoot: root, slug: "merge-blocked", status: "reviewed", agent: "helper-b" })
    assert.equal((await choreStatus(root, "merge-blocked")).status, "reviewed")

    await setChoreStatus({ repoRoot: root, slug: "merge-blocked", status: "blocked", waitingOn: "task-master" })
    await assert.rejects(setChoreStatus({ repoRoot: root, slug: "merge-blocked", status: "done" }), /transition not allowed/)
  })
})

test("claim titles use a safe slug when chore requests contain long identifiers", async () => {
  await withRoot(async ({ root }) => {
    const slug = "tracker-card-all-open"
    await addChore(root, slug)
    const chorePath = join(root, "chores", "wip", slug, "chore.yaml")
    const request = "The tracker card says 'No open tasks assigned to the user' but the user has 70 assigned tasks (29 in list 900000000001, 36 in list 900000000002). List everything on the user's board except tasks in a finished status (closed, deployed, done, complete). Include in progress, to do, backlog, and needs triage. Fix the root cause."
    await writeFile(chorePath, `kind: chore
created_at: "2026-10-27T00:00:00Z"
status: queued
blocked:
  waiting_on: null
request: ${JSON.stringify(request)}
profile: opencode
model: openai/gpt-6-luna
`)

    const chore = parseChoreRecord(await readFile(chorePath, "utf8"), slug)
    const next = nextHelperAction({ agentName: "helper-a", repoRoot: root, chores: [chore], events: [] })
    assert.equal(next.action, "start")
    await setChoreStatus({ repoRoot: root, slug, status: "in_progress", agent: "helper-a" })

    const status = await choreStatus(root, slug)
    const events = (await readFile(join(root, "chores", "events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse)
    const claim = events.find((event) => event.event_type === "chore_status_changed")
    assert.equal(status.status, "in_progress")
    assert.equal(claim.title, `Chore ${slug}`)
    assert.equal(claim.title.includes("900000000001"), false)
  })
})

test("failed status validation rolls back and records the field and reason", async () => {
  await withRoot(async ({ root }) => {
    await addChore(root, "validation-failure")
    await assert.rejects(setChoreStatus({
      repoRoot: root,
      slug: "validation-failure",
      status: "in_progress",
      agent: "helper-a",
      reason: "Contact me at person@example.test",
    }), /rolled back because event publish failed: summary contains sensitive data/)
    assert.equal((await choreStatus(root, "validation-failure")).status, "queued")
    const events = (await readFile(join(root, "chores", "events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(events.length, 1)
    assert.equal(events[0].event_type, "status_change_failed")
    assert.match(events[0].summary, /summary contains sensitive data/)
    assert.equal(events[0].summary.includes("person@example.test"), false)
  })
})

test("next action reviews others first and leaves merges to the watcher", () => {
  const chore = (slug, status, createdAt = "2026-10-27T01:00:00Z") => parseChoreRecord(choreYaml({ status, createdAt }), slug)
  const repo = "/synthetic/qa-dashboard"

  const own = nextHelperAction({ agentName: "helper-a", repoRoot: repo,
    chores: [chore("mine", "needs_review"), chore("theirs", "needs_review", "2026-10-27T02:00:00Z")],
    events: [statusEvent("mine", "needs_review", "helper-a"), statusEvent("theirs", "needs_review", "helper-b")] })
  assert.equal(own.action, "review")
  assert.equal(own.slug, "theirs")
  assert.equal(own.submitted_by, "helper-b")
  assert.match(own.commands.pass, /set-chore-status\.mjs theirs reviewed --agent helper-a$/)

  const watcherOwnedMerge = nextHelperAction({ agentName: "helper-a", repoRoot: repo,
    chores: [chore("mine", "reviewed"), chore("theirs", "reviewed")],
    events: [statusEvent("mine", "needs_review", "helper-a"), statusEvent("theirs", "needs_review", "helper-b")] })
  assert.deepEqual(watcherOwnedMerge, { action: "idle", reason: "nothing to do" })

  const onlyOwn = nextHelperAction({ agentName: "helper-a", repoRoot: repo,
    chores: [chore("mine", "needs_review"), chore("later", "queued")],
    events: [statusEvent("mine", "in_progress", "helper-a"), statusEvent("mine", "needs_review", "helper-a")] })
  assert.deepEqual([onlyOwn.action, onlyOwn.slug], ["start", "later"])

  const submitted = ["first", "second", "third"].map((slug) => chore(slug, "needs_review"))
  const submittedEvents = submitted.flatMap((item) => [
    statusEvent(item.slug, "in_progress", "helper-a"),
    statusEvent(item.slug, "needs_review", "helper-a", "in_progress"),
  ])
  const nextWork = nextHelperAction({
    agentName: "helper-a",
    repoRoot: repo,
    maxParallel: 3,
    chores: [...submitted, chore("fourth", "queued")],
    events: submittedEvents,
  })
  assert.deepEqual([nextWork.action, nextWork.slug], ["start", "fourth"])

  const resume = nextHelperAction({ agentName: "helper-a", repoRoot: repo,
    chores: [chore("mine", "in_progress"), chore("later", "queued")],
    events: [statusEvent("mine", "needs_review", "helper-a"), statusEvent("mine", "in_progress", "helper-b", "needs_review")] })
  assert.deepEqual([resume.action, resume.slug], ["resume", "mine"])

  const start = nextHelperAction({ agentName: "helper-a", repoRoot: repo,
    chores: [chore("newer", "queued", "2026-10-27T03:00:00Z"), chore("older", "queued", "2026-10-27T02:00:00Z")], events: [] })
  assert.deepEqual([start.action, start.slug], ["start", "older"])
  assert.match(start.commands.claim, /older in_progress --agent helper-a --expect queued$/)

  // The seat count caps chores in progress: a fourth chore occupant never starts.
  const capped = nextHelperAction({ agentName: "helper-d", repoRoot: repo, maxParallel: 3,
    chores: [chore("one", "in_progress"), chore("two", "in_progress"), chore("three", "in_progress"), chore("four", "queued")],
    events: [statusEvent("one", "in_progress", "helper-a"), statusEvent("two", "in_progress", "helper-b"), statusEvent("three", "in_progress", "helper-c")] })
  assert.equal(capped.action, "idle")

  assert.deepEqual(nextHelperAction({ agentName: "helper-a", repoRoot: repo, chores: [chore("x", "done")], events: [] }),
    { action: "idle", reason: "nothing to do" })
  assert.throws(() => nextHelperAction({ agentName: "bad name;", repoRoot: repo }), /invalid agent name/)
})

test("architecture reviews go only to arch-1; reviewed work is watcher-owned", () => {
  const chore = (slug, status, reviewTier = "normal") => parseChoreRecord(choreYaml({ status, reviewTier }), slug)
  const repo = "/synthetic/qa-dashboard"
  const chores = [chore("normal-review", "needs_review"), chore("arch-review", "needs_review", "arch")]
  const events = [
    statusEvent("normal-review", "needs_review", "author-normal"),
    statusEvent("arch-review", "needs_review", "author-arch"),
  ]
  assert.deepEqual(
    [nextHelperAction({ agentName: "chore-1", repoRoot: repo, chores, events }).action,
      nextHelperAction({ agentName: "chore-1", repoRoot: repo, chores, events }).slug],
    ["review", "normal-review"],
  )
  assert.deepEqual(
    [nextHelperAction({ agentName: "arch-1", repoRoot: repo, chores, events }).action,
      nextHelperAction({ agentName: "arch-1", repoRoot: repo, chores, events }).slug],
    ["review", "arch-review"],
  )
  const archSubmitter = nextHelperAction({
    agentName: "arch-1", repoRoot: repo, chores: [chore("own-arch-review", "needs_review", "arch")],
    events: [statusEvent("own-arch-review", "needs_review", "arch-1")],
  })
  assert.deepEqual(archSubmitter, { action: "idle", reason: "nothing to do" })

  const reviewed = [chore("normal-merge", "reviewed"), chore("arch-merge", "reviewed", "arch")]
  const mergeEvents = [
    statusEvent("normal-merge", "needs_review", "author-normal"),
    statusEvent("arch-merge", "needs_review", "author-arch"),
  ]
  assert.deepEqual(nextHelperAction({ agentName: "chore-1", repoRoot: repo, chores: reviewed, events: mergeEvents }),
    { action: "idle", reason: "nothing to do" })
  assert.deepEqual(nextHelperAction({ agentName: "arch-1", repoRoot: repo, chores: reviewed, events: mergeEvents }),
    { action: "idle", reason: "nothing to do" })
})

test("Claude Team profiles review dashboard chores and never chores outside that scope", () => {
  const chore = (slug, status) => parseChoreRecord(choreYaml({ status }), slug)
  const repo = "/synthetic/qa-dashboard"
  const events = [
    statusEvent("review-chore", "needs_review", "author"),
    { event_type: "agent_profile_recorded", item_type: "agent", item_id: "team-1", agent_name: "team-1", profile: "claude-team" },
  ]
  const team = nextHelperAction({ agentName: "team-1", repoRoot: repo, chores: [chore("review-chore", "needs_review")], events })
  assert.deepEqual([team.action, team.slug], ["review", "review-chore"])

  const outside = nextHelperAction({
    agentName: "team-1",
    repoRoot: repo,
    chores: [{ ...chore("review-chore", "needs_review"), scope: "example-platform" }],
    events,
  })
  assert.deepEqual(outside, { action: "idle", reason: "nothing to do" })
})

test("Claude Team profiles are recorded from helper_started and agent_profile_recorded events", () => {
  const chore = (slug, status) => parseChoreRecord(choreYaml({ status }), slug)
  const repo = "/synthetic/qa-dashboard"
  const events = [
    statusEvent("review-chore", "needs_review", "author"),
    statusEvent("merge-chore", "needs_review", "author"),
    statusEvent("merge-chore", "reviewed", "reviewer", "needs_review"),
    { event_type: "agent_profile_recorded", item_type: "agent", item_id: "chore-2", agent_name: "chore-2", profile: "claude-team" },
  ]
  assert.equal(recordedAgentProfile([{ event_type: "helper_started", agent_name: "team-worker", profile: "claude-team" }], "team-worker"), "claude-team")
  assert.equal(recordedAgentProfile([{ event_type: "agent_profile_recorded", agent_name: "team-worker", profile: "claude-team" }], "team-worker"), "claude-team")

  const team = nextHelperAction({
    agentName: "chore-2",
    repoRoot: repo,
    chores: [chore("review-chore", "needs_review"), chore("merge-chore", "reviewed")],
    events,
  })
  assert.deepEqual([team.action, team.slug], ["review", "review-chore"])

  const unknown = nextHelperAction({
    agentName: "unrecorded-helper",
    repoRoot: repo,
    chores: [chore("review-chore", "needs_review")],
    events: [statusEvent("review-chore", "needs_review", "author")],
  })
  assert.deepEqual([unknown.action, unknown.slug], ["review", "review-chore"])

  const assigned = nextHelperAction({
    agentName: "chore-1",
    repoRoot: repo,
    chores: [chore("unassigned-queue", "queued"), chore("queued-chore", "queued")],
    events: [...events, {
      event_type: "work_assigned", item_type: "chore", work_type: "chore",
      item_id: "queued-chore", work_id: "queued-chore", assigned_agent: "chore-1",
    }],
  })
  assert.deepEqual([assigned.action, assigned.slug], ["start", "queued-chore"])

  const noAssignment = nextHelperAction({
    agentName: "chore-2",
    repoRoot: repo,
    chores: [chore("unassigned-queue", "queued")],
    events,
  })
  // Without an assignment a Team helper takes the head of the queue like anyone else.
  assert.deepEqual([noAssignment.action, noAssignment.slug], ["start", "unassigned-queue"])
})

test("helper-next prints one JSON line for the agent", async () => {
  await withRoot(async ({ root }) => {
    await addChore(root, "first")
    // A fake ps that finds nothing keeps any Claude process above this run out of the check.
    const noPs = await mkdtemp(join(tmpdir(), "qa-no-ps-"))
    await writeFile(join(noPs, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    const output = execFileSync(process.execPath, [join(repoRoot, "scripts", "helper-next.mjs"), "helper-a"], {
      env: { ...process.env, QA_DASHBOARD_ROOT: root, PATH: `${noPs}:${process.env.PATH}` },
      encoding: "utf8",
    })
    await rm(noPs, { recursive: true, force: true })
    assert.equal(output.trim().split("\n").length, 1)
    assert.deepEqual([JSON.parse(output).action, JSON.parse(output).slug], ["start", "first"])
  })
})

test("blocked owner resumes in the existing worktree without creating another one", async () => {
  await withRoot(async ({ root }) => {
    await addChore(root, "blocked-work")
    const chorePath = join(root, "chores", "wip", "blocked-work", "chore.yaml")
    const initial = await readFile(chorePath, "utf8")
    await writeFile(chorePath, `${initial}worktree: "/synthetic/worktrees/blocked-work"\n`)
    await setChoreStatus({ repoRoot: root, slug: "blocked-work", status: "in_progress", agent: "helper-a" })
    await setChoreStatus({
      repoRoot: root,
      slug: "blocked-work",
      status: "blocked",
      waitingOn: "task-master",
      agent: "helper-a",
    })

    const events = (await readFile(join(root, "chores", "events.jsonl"), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line))
    const chore = await choreStatus(root, "blocked-work")
    const next = nextHelperAction({ agentName: "helper-a", repoRoot: root, chores: [chore], events })
    assert.equal(next.action, "resume")
    assert.equal(next.worktree, "/synthetic/worktrees/blocked-work")
    assert.match(next.commands.resume, /blocked-work in_progress --agent helper-a$/)
    assert.equal(next.commands.worktree, undefined)

    await assert.rejects(setChoreStatus({ repoRoot: root, slug: "blocked-work", status: "in_progress", agent: "helper-b" }), /only the chore owner/)
    await setChoreStatus({ repoRoot: root, slug: "blocked-work", status: "in_progress", agent: "helper-a" })
    const resumed = await choreStatus(root, "blocked-work")
    assert.deepEqual([resumed.status, resumed.waiting_on, resumed.worktree], ["in_progress", null, "/synthetic/worktrees/blocked-work"])
  })
})

test("a new occupant of a chore seat resumes the previous occupant's in-progress chore", () => {
  const chore = (slug, status) => parseChoreRecord(choreYaml({ status }), slug)
  const events = [
    statusEvent("mine", "in_progress", "chore-2"),
    { event_type: "seat_occupied", seat: "chore-2", agent_name: "chore-2", pane_id: "p9", profile: "opencode", model: "openai/gpt-6-luna" },
  ]
  const chores = [chore("mine", "in_progress"), chore("later", "queued")]
  const resumed = nextHelperAction({ agentName: "chore-2", repoRoot: repoRoot, chores, events })
  assert.deepEqual([resumed.action, resumed.slug], ["resume", "mine"])
  const other = nextHelperAction({ agentName: "chore-3", repoRoot: repoRoot, chores, events })
  assert.deepEqual([other.action, other.slug], ["start", "later"])
})

test("helper-next returns the policy fields of the chore it names", () => {
  const record = parseChoreRecord(choreYaml({ status: "queued" }), "policy-chore")
  const policied = { ...record, review_policy: "strict", addendum: "Hub route only" }
  const action = nextHelperAction({ agentName: "helper-a", repoRoot: "/synthetic/qa-dashboard", chores: [policied], events: [] })
  assert.deepEqual([action.action, action.slug], ["start", "policy-chore"])
  assert.deepEqual([action.review_policy, action.addendum], ["strict", "Hub route only"])
})
