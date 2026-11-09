import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createChoreWorktree, filesWithConflictMarkers } from "../src/chore-worktrees.mjs"
import { setChoreStatus } from "../src/chore-status.mjs"
import { fieldValue, readChoreRecordText, setFields, writeChoreRecord } from "../src/core/chore-record.mjs"
import { mergeReviewedQueue } from "../src/flow/merge-queue.mjs"
import { nextHelperAction } from "../src/helper-loop.mjs"
import { readChoreRecords, readProgressEvents } from "../src/progress-board.mjs"

const CHECKS = { check: "node -e 'process.exit(0)'", test: "node -e 'process.exit(0)'" }
const noSnapshot = async () => {}

// A synthetic main with two chores that will overlap on line one. Each chore is a branch worktree.
async function withRepo(run) {
  const parent = await mkdtemp(join(tmpdir(), "qa-merge-rebase-"))
  const root = join(parent, "qa-dashboard")
  const git = (args, cwd = root) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  await mkdir(root, { recursive: true })
  await writeFile(join(root, ".gitignore"), "chores/events.jsonl\nchores/.merge.lock\nnode_modules/\n")
  await writeFile(join(root, "tracked.txt"), "one\ntwo\nthree\n")
  await writeFile(join(root, "package.json"), JSON.stringify({ private: true, scripts: CHECKS }))
  for (const slug of ["alpha", "beta"]) {
    await mkdir(join(root, "chores", "wip", slug), { recursive: true })
    await writeFile(join(root, "chores", "wip", slug, "chore.yaml"), `kind: chore
created_at: "2026-10-27T00:00:00Z"
status: queued
blocked:
  waiting_on: null
request: Synthetic rebase test ${slug}
profile: opencode
model: openai/gpt-6-luna
`)
  }
  git(["init", "-q"])
  git(["branch", "-M", "main"])
  git(["config", "user.name", "Test Worker"])
  git(["config", "user.email", "test@example.test"])
  git(["add", "."])
  git(["commit", "-qm", "temporary committed baseline"])
  try { await run({ parent, root, git }) }
  finally { await rm(parent, { recursive: true, force: true }) }
}

// Claims a chore, commits the claim on main, and creates its branch worktree from main.
async function branchChore({ parent, root, git, slug }) {
  await setChoreStatus({ repoRoot: root, slug, status: "in_progress", agent: "helper-a" })
  git(["add", "chores/wip"])
  git(["commit", "-qm", `claim ${slug}`])
  return createChoreWorktree({ repoRoot: root, slug, worktreeRoot: join(parent, "worktrees") })
}

// Writes the chore's work, commits it on its branch, and submits it through review.
async function submitChore({ root, git, worktree, slug, edits }) {
  for (const [file, text] of Object.entries(edits)) {
    await writeFile(join(worktree, file), text)
    git(["add", file], worktree)
  }
  git(["add", "-A"], worktree)
  git(["commit", "-qm", `chore(${slug}): work`], worktree)
  await setChoreStatus({ repoRoot: root, slug, status: "needs_review", agent: "helper-a" })
  await setChoreStatus({ repoRoot: root, slug, status: "reviewed", agent: "helper-b" })
}

async function choreRecord(root, slug) {
  return readChoreRecordText(join(root, "chores", "wip", slug, "chore.yaml"))
}

async function setRecord(root, slug, fields) {
  const path = join(root, "chores", "wip", slug, "chore.yaml")
  await writeChoreRecord(path, setFields(await readChoreRecordText(path), fields))
}

test("overlapping chores: conflict leaves markers, the helper resolves, the queue merges", async () => {
  await withRepo(async ({ parent, root, git }) => {
    const alpha = await branchChore({ parent, root, git, slug: "alpha" })
    const beta = await branchChore({ parent, root, git, slug: "beta" })
    await submitChore({ root, git, worktree: alpha.worktree, slug: "alpha", edits: { "tracked.txt": "one alpha\ntwo\nthree\n" } })
    await submitChore({ root, git, worktree: beta.worktree, slug: "beta", edits: { "tracked.txt": "one beta\ntwo\nthree\n" } })

    const first = await mergeReviewedQueue({ repoRoot: root, slug: "alpha", agentName: "helper-c", snapshot: noSnapshot })
    assert.equal(first.results[0].status, "done")

    // Beta conflicts with alpha on line one: main is untouched, beta stays reviewed, and the markers wait for a helper.
    const conflict = await mergeReviewedQueue({ repoRoot: root, slug: "beta", agentName: "helper-c", snapshot: noSnapshot })
    assert.equal(conflict.results[0].status, "rebase_resolve", conflict.results[0].reason)
    assert.deepEqual(conflict.results[0].conflicted, ["tracked.txt"])
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "one alpha\ntwo\nthree\n")
    assert.match(await choreRecord(root, "beta"), /^status: reviewed$/m)
    assert.equal(fieldValue(await choreRecord(root, "beta"), "rebase_conflicts"), "tracked.txt")
    assert.equal(fieldValue(await choreRecord(root, "beta"), "rebase_attempts"), "1")
    assert.match(await readFile(join(beta.worktree, "tracked.txt"), "utf8"), /^<{7} /m)
    assert.deepEqual(await filesWithConflictMarkers(beta.worktree, ["tracked.txt"]), ["tracked.txt"])

    // helper-next offers the resolve while markers remain, and the merge once they are gone.
    const chores = await readChoreRecords(join(root, "chores", "wip"))
    const events = await readProgressEvents(join(root, "chores", "events.jsonl"))
    const pending = nextHelperAction({ agentName: "helper-c", chores, events, repoRoot: root, unresolved: { beta: ["tracked.txt"] } })
    assert.equal(pending.action, "rebase_resolve")
    assert.deepEqual(pending.conflicted, ["tracked.txt"])
    const ready = nextHelperAction({ agentName: "helper-c", chores, events, repoRoot: root, unresolved: { beta: [] } })
    assert.equal(ready.action, "merge")
    assert.match(ready.commands.merge, /merge-queue\.mjs beta --agent helper-c/)

    await writeFile(join(beta.worktree, "tracked.txt"), "one alpha and beta\ntwo\nthree\n")
    const merged = await mergeReviewedQueue({ repoRoot: root, slug: "beta", agentName: "helper-c", snapshot: noSnapshot })
    assert.equal(merged.results[0].status, "done", merged.results[0].reason)
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "one alpha and beta\ntwo\nthree\n")
  })
})

test("resolving with edits outside the conflicts sends the chore back to review", async () => {
  await withRepo(async ({ parent, root, git }) => {
    const alpha = await branchChore({ parent, root, git, slug: "alpha" })
    const beta = await branchChore({ parent, root, git, slug: "beta" })
    await submitChore({ root, git, worktree: alpha.worktree, slug: "alpha", edits: { "tracked.txt": "one alpha\ntwo\nthree\n" } })
    await submitChore({ root, git, worktree: beta.worktree, slug: "beta", edits: { "tracked.txt": "one beta\ntwo\nthree\n" } })
    await mergeReviewedQueue({ repoRoot: root, slug: "alpha", agentName: "helper-c", snapshot: noSnapshot })
    await mergeReviewedQueue({ repoRoot: root, slug: "beta", agentName: "helper-c", snapshot: noSnapshot })

    await writeFile(join(beta.worktree, "tracked.txt"), "one alpha and beta\ntwo\nthree\n")
    await writeFile(join(beta.worktree, "extra.txt"), "not part of the conflict\n")
    const result = await mergeReviewedQueue({ repoRoot: root, slug: "beta", agentName: "helper-c", snapshot: noSnapshot })
    assert.equal(result.results[0].status, "needs_review", result.results[0].reason)
    assert.deepEqual([...result.results[0].files].sort(), ["extra.txt", "tracked.txt"])
    assert.match(await choreRecord(root, "beta"), /^status: needs_review$/m)
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "one alpha\ntwo\nthree\n")
  })
})

test("a clean merge with main needs no resolve and merges in one pass", async () => {
  await withRepo(async ({ parent, root, git }) => {
    const alpha = await branchChore({ parent, root, git, slug: "alpha" })
    const beta = await branchChore({ parent, root, git, slug: "beta" })
    await submitChore({ root, git, worktree: alpha.worktree, slug: "alpha", edits: { "tracked.txt": "one alpha\ntwo\nthree\n" } })
    await submitChore({ root, git, worktree: beta.worktree, slug: "beta", edits: { "tracked.txt": "one\ntwo\nthree beta\n" } })
    await mergeReviewedQueue({ repoRoot: root, slug: "alpha", agentName: "helper-c", snapshot: noSnapshot })

    const result = await mergeReviewedQueue({ repoRoot: root, slug: "beta", agentName: "helper-c", snapshot: noSnapshot })
    assert.equal(result.results[0].status, "done")
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "one alpha\ntwo\nthree beta\n")
  })
})

test("a chore that has already merged with main twice blocks on the task master", async () => {
  await withRepo(async ({ parent, root, git }) => {
    const alpha = await branchChore({ parent, root, git, slug: "alpha" })
    const beta = await branchChore({ parent, root, git, slug: "beta" })
    await submitChore({ root, git, worktree: alpha.worktree, slug: "alpha", edits: { "tracked.txt": "one alpha\ntwo\nthree\n" } })
    await submitChore({ root, git, worktree: beta.worktree, slug: "beta", edits: { "tracked.txt": "one beta\ntwo\nthree\n" } })
    await mergeReviewedQueue({ repoRoot: root, slug: "alpha", agentName: "helper-c", snapshot: noSnapshot })
    await setRecord(root, "beta", { rebase_attempts: "2" })

    const result = await mergeReviewedQueue({ repoRoot: root, slug: "beta", agentName: "helper-c", snapshot: noSnapshot })
    assert.equal(result.results[0].status, "blocked")
    assert.match(result.results[0].reason, /after 2 merges/)
    assert.match(await choreRecord(root, "beta"), /^status: blocked$/m)
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "one alpha\ntwo\nthree\n")
  })
})
