import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createChoreWorktree } from "../src/chore-worktrees.mjs"
import { writeFakeHerdrBinary } from "../src/herdr/fake-herdr.mjs"
import { mergeReviewedQueue, withMergeLock } from "../src/flow/merge-queue.mjs"
import { snapshotMain } from "../src/main-snapshot.mjs"
import { setChoreStatus } from "../src/chore-status.mjs"
import { appendProgressEvent } from "../src/progress-events.mjs"
import { nextHelperAction } from "../src/helper-loop.mjs"

const repoRoot = new URL("..", import.meta.url).pathname
const commitScript = join(repoRoot, "scripts", "commit-chore.mjs")
const bootstrapScript = join(repoRoot, "scripts", "bootstrap-baseline-commit.mjs")
const mergeBaselineScript = join(repoRoot, "scripts", "merge-chore-worktree.mjs")

async function withGitRepo(run, { checks = { check: "node -e 'process.exit(0)'", test: "node -e 'process.exit(0)'" } } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "qa-git-flow-"))
  const root = join(parent, "qa-dashboard")
  const git = (args, cwd = root) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  await mkdir(join(root, "chores", "wip", "synthetic"), { recursive: true })
  await writeFile(join(root, ".gitignore"), "chores/events.jsonl\nchores/.merge.lock\nchores/wip/*/.lock\nchores/wip/*/.lock.sqlite*\nnode_modules/\nignored.txt\n")
  await writeFile(join(root, "tracked.txt"), "base\n")
  await writeFile(join(root, "package.json"), JSON.stringify({ private: true, scripts: checks }))
  await writeFile(join(root, "chores", "wip", "synthetic", "chore.yaml"), `kind: chore
created_at: "2026-10-27T00:00:00Z"
status: queued
blocked:
  waiting_on: null
request: Synthetic git flow test
profile: opencode
model: openai/gpt-6-luna
`)
  git(["init", "-q"])
  git(["branch", "-M", "main"])
  git(["config", "user.name", "Test Worker"])
  git(["config", "user.email", "test@example.test"])
  git(["add", "."])
  git(["commit", "-qm", "temporary committed baseline"])
  try { await run({ parent, root, git }) }
  finally { await rm(parent, { recursive: true, force: true }) }
}

async function fakeHerdr(parent, agents) {
  const file = join(parent, "agents.json")
  const binary = join(parent, "herdr-fake")
  await writeFile(file, JSON.stringify({ result: { agents } }))
  await writeFakeHerdrBinary(binary)
  return { file, binary }
}

async function createBranchChore({ parent, root, slug = "synthetic", git, owner = "helper-a" }) {
  await setChoreStatus({ repoRoot: root, slug, status: "in_progress", agent: owner })
  // A dirty main makes createChoreWorktree build a baseline worktree, so commit the claim first.
  git(["add", "chores/wip"])
  git(["commit", "-qm", `claim ${slug}`])
  const created = await createChoreWorktree({
    repoRoot: root,
    slug,
    worktreeRoot: join(parent, "qa-dashboard-worktrees"),
  })
  return created
}

async function submitBranchChore({ root, slug = "synthetic", submitter = "helper-a", reviewer = "helper-b" }) {
  await setChoreStatus({ repoRoot: root, slug, status: "needs_review", agent: submitter })
  await setChoreStatus({ repoRoot: root, slug, status: "reviewed", agent: reviewer })
}

test("a rework commits from changes_requested on the chore branch", async () => {
  await withGitRepo(async ({ parent, root, git }) => {
    const created = await createBranchChore({ parent, root, git })
    await writeFile(join(created.worktree, "tracked.txt"), "first result\n")
    git(["add", "tracked.txt"], created.worktree)
    const fake = await fakeHerdr(parent, [{ name: "helper-a", agent: "opencode", pane_id: "w2:p1", agent_status: "working" }])
    const env = { ...process.env, QA_DASHBOARD_ROOT: root, HERDR_BIN_PATH: fake.binary, TEST_AGENT_LIST: fake.file }
    execFileSync(process.execPath, [commitScript, "synthetic", "--agent", "helper-a"], { cwd: root, env })
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "needs_review", agent: "helper-a" })
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "changes_requested", agent: "helper-b", reason: "needs a test" })

    await writeFile(join(created.worktree, "tracked.txt"), "reworked result\n")
    git(["add", "tracked.txt"], created.worktree)
    const before = git(["rev-parse", "HEAD"], created.worktree)
    execFileSync(process.execPath, [commitScript, "synthetic", "--agent", "helper-a"], { cwd: root, env })
    assert.notEqual(git(["rev-parse", "HEAD"], created.worktree), before)
    assert.equal(git(["show", "HEAD:tracked.txt"], created.worktree), "reworked result")
    assert.equal(git(["rev-parse", "main"]), git(["rev-parse", "main"], created.worktree))
  })
})

test("clean-baseline chore commits only its branch and adds the Claude trailer", async () => {
  await withGitRepo(async ({ parent, root, git }) => {
    const created = await createBranchChore({ parent, root, git, owner: "claude-helper" })
    assert.equal(created.mode, "branch")
    await writeFile(join(created.worktree, "tracked.txt"), "helper changes\n")
    await writeFile(join(created.worktree, "new-source.txt"), "new source\n")
    git(["add", "tracked.txt"], created.worktree)

    const fake = await fakeHerdr(parent, [{ name: "claude-helper", agent: "claude", pane_id: "w2:p4", agent_status: "working" }])
    const output = execFileSync(process.execPath, [commitScript, "synthetic", "--agent", "claude-helper"], {
      cwd: root,
      env: { ...process.env, QA_DASHBOARD_ROOT: root, HERDR_BIN_PATH: fake.binary, TEST_AGENT_LIST: fake.file },
      encoding: "utf8",
    })
    const result = JSON.parse(output)
    assert.equal(result.branch, "chore/synthetic")
    assert.equal(result.kind, "claude")
    assert.equal(git(["branch", "--show-current"], created.worktree), "chore/synthetic")
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "base\n")
    assert.equal(git(["show", "chore/synthetic:tracked.txt"], root), "helper changes")
    assert.equal(git(["show", "chore/synthetic:new-source.txt"], root), "new source")
    assert.match(git(["show", "-s", "--format=%B", "chore/synthetic"], root), /chore\(synthetic\): implement chore/)
    assert.match(git(["show", "-s", "--format=%B", "chore/synthetic"], root), /Co-Authored-By: Claude <noreply@anthropic.com>/)
    assert.equal(git(["rev-parse", "main"], root), git(["rev-parse", "HEAD"], root))
  })
})

test("commit script refuses to commit from main", async () => {
  await withGitRepo(async ({ root, git }) => {
    const chorePath = join(root, "chores", "wip", "synthetic", "chore.yaml")
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "in_progress", agent: "helper-a" })
    const text = (await readFile(chorePath, "utf8"))
      .concat(`worktree: ${JSON.stringify(root)}\nworktree_mode: branch\nbranch: chore/synthetic\n`)
    await writeFile(chorePath, text)
    const before = git(["rev-parse", "HEAD"])
    assert.throws(() => execFileSync(process.execPath, [commitScript, "synthetic", "--agent", "helper-a"], {
      cwd: root,
      env: { ...process.env, QA_DASHBOARD_ROOT: root },
      encoding: "utf8",
    }), /refusing to commit from the main repository/)
    assert.equal(git(["rev-parse", "HEAD"]), before)
  })
})

test("commit script refuses an agent that does not own the chore", async () => {
  await withGitRepo(async ({ parent, root, git }) => {
    const created = await createBranchChore({ parent, root, git, owner: "helper-a" })
    await writeFile(join(created.worktree, "tracked.txt"), "unowned changes\n")
    const fake = await fakeHerdr(parent, [{ name: "helper-b", agent: "opencode", pane_id: "w2:p4", agent_status: "working" }])
    assert.throws(() => execFileSync(process.execPath, [commitScript, "synthetic", "--agent", "helper-b"], {
      cwd: root,
      env: { ...process.env, QA_DASHBOARD_ROOT: root, HERDR_BIN_PATH: fake.binary, TEST_AGENT_LIST: fake.file },
      encoding: "utf8",
    }), /does not own chore synthetic/)
    assert.equal(git(["rev-parse", "HEAD"], created.worktree), git(["rev-parse", "main"], root))
  })
})

test("commit script refuses a matching chore branch outside registered worktrees", async () => {
  await withGitRepo(async ({ parent, root, git }) => {
    const created = await createBranchChore({ parent, root, git, owner: "helper-a" })
    const clone = join(parent, "unregistered-clone")
    git(["clone", "-q", root, clone], root)
    git(["checkout", "-q", "-b", "chore/synthetic", "origin/chore/synthetic"], clone)
    const chorePath = join(root, "chores", "wip", "synthetic", "chore.yaml")
    const choreText = (await readFile(chorePath, "utf8"))
      .replace(created.worktree, clone)
    await writeFile(chorePath, choreText)
    assert.throws(() => execFileSync(process.execPath, [commitScript, "synthetic", "--agent", "helper-a"], {
      cwd: root,
      env: { ...process.env, QA_DASHBOARD_ROOT: root },
      encoding: "utf8",
    }), /not registered with the main repository/)
    assert.equal(git(["rev-parse", "HEAD"], clone), git(["rev-parse", "chore/synthetic"], root))
  })
})

test("helper-next gives a different agent the branch diff and verification commands", async () => {
  const events = [{ event_type: "chore_status_changed", item_id: "synthetic", status: "needs_review", agent: "helper-a" }]
  const action = nextHelperAction({
    agentName: "helper-b",
    repoRoot: "/repo",
    chores: [{
      slug: "synthetic",
      status: "needs_review",
      worktree: "/repo-worktrees/synthetic path",
      worktree_mode: "branch",
      branch: "chore/synthetic",
    }],
    events,
  })
  assert.equal(action.action, "review")
  assert.equal(action.submitted_by, "helper-a")
  assert.equal(action.commands.diff, "git diff main...chore/synthetic")
  assert.equal(action.commands.check, "cd '/repo-worktrees/synthetic path' && npm run check && npm test")
  assert.match(action.commands.pass, /set-chore-status\.mjs synthetic reviewed --agent helper-b$/)
})

test("helper-next prints the branch commit command when its author resumes", () => {
  const action = nextHelperAction({
    agentName: "helper-a",
    repoRoot: "/repo",
    chores: [{
      slug: "synthetic",
      status: "in_progress",
      worktree: "/repo-worktrees/synthetic",
      worktree_mode: "branch",
      branch: "chore/synthetic",
    }],
    events: [{ event_type: "chore_status_changed", item_id: "synthetic", status: "in_progress", agent: "helper-a" }],
  })
  assert.equal(action.action, "resume")
  assert.equal(action.worktree_mode, "branch")
  assert.match(action.commands.commit, /commit-chore\.mjs synthetic --agent helper-a$/)
})

test("snapshot contains tracked, untracked, and event files but skips ignored files and keeps ten", async () => {
  await withGitRepo(async ({ parent, root }) => {
    await writeFile(join(root, "untracked.txt"), "untracked source\n")
    await writeFile(join(root, "ignored.txt"), "ignored source\n")
    await mkdir(join(root, "chores"), { recursive: true })
    await writeFile(join(root, "chores", "events.jsonl"), "synthetic event\n")
    const snapshots = join(parent, "snapshots")
    let last
    for (let index = 0; index < 12; index += 1) {
      last = await snapshotMain({
        repoRoot: root,
        snapshotDirectory: snapshots,
        now: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
      })
    }
    assert.equal((await readdir(snapshots)).filter((name) => name.endsWith(".tar.gz")).length, 10)
    const entries = execFileSync("tar", ["-tzf", last.archive], { encoding: "utf8" })
    assert.match(entries, /tracked\.txt/)
    assert.match(entries, /untracked\.txt/)
    assert.match(entries, /chores\/events\.jsonl/)
    assert.doesNotMatch(entries, /ignored\.txt/)
    assert.doesNotMatch(entries, /node_modules/)
  })
})

test("baseline bootstrap previews working-tree files without staging or committing", async () => {
  await withGitRepo(async ({ root, git }) => {
    await writeFile(join(root, "tracked.txt"), "modified\n")
    await writeFile(join(root, "untracked-source.txt"), "new source\n")
    const output = execFileSync(process.execPath, [bootstrapScript], {
      cwd: root,
      env: { ...process.env, QA_DASHBOARD_ROOT: root },
      encoding: "utf8",
    })
    const preview = JSON.parse(output)
    assert.equal(preview.mode, "preview")
    assert.deepEqual(preview.files.sort(), ["tracked.txt", "untracked-source.txt"])
    assert.equal(git(["diff", "--cached", "--name-only"]), "")
    assert.equal(git(["rev-parse", "HEAD"]), git(["rev-parse", "main"]))
  })
})

async function reviewedBranch({ parent, root, git, checks }) {
  const created = await createBranchChore({ parent, root, git })
  await writeFile(join(created.worktree, "tracked.txt"), "branch result\n")
  git(["add", "tracked.txt"], created.worktree)
  const fake = await fakeHerdr(parent, [{ name: "helper-a", agent: "opencode", pane_id: "w2:p1", agent_status: "working" }])
  execFileSync(process.execPath, [commitScript, "synthetic", "--agent", "helper-a"], {
    cwd: root,
    env: { ...process.env, QA_DASHBOARD_ROOT: root, HERDR_BIN_PATH: fake.binary, TEST_AGENT_LIST: fake.file },
  })
  await submitBranchChore({ root })
  const snapshotDirectory = join(parent, "snapshots")
  const snapshot = (options) => snapshotMain({ ...options, snapshotDirectory })
  return { created, snapshotDirectory, snapshot }
}

test("single merge lock serializes watcher and user queue calls", async () => {
  await withGitRepo(async ({ root }) => {
    let ran = false
    await withMergeLock(root, async () => {
      await assert.rejects(withMergeLock(root, async () => { ran = true }), /merge lock is held/)
    })
    assert.equal(ran, false)
    await assert.rejects(readFile(join(root, "chores", ".merge.lock")), { code: "ENOENT" })
  })
})

test("merge queue snapshots, merges, verifies, completes, and cleans a reviewed branch", async () => {
  await withGitRepo(async ({ parent, root, git }) => {
    const { created, snapshotDirectory, snapshot } = await reviewedBranch({ parent, root, git })
    const result = await mergeReviewedQueue({ repoRoot: root, slug: "synthetic", agentName: "helper-c", snapshot })
    assert.equal(result.merged, 1)
    assert.equal(result.results[0].status, "done")
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "branch result\n")
    assert.equal((await readFile(join(root, "chores", "wip", "synthetic", "chore.yaml"), "utf8")).match(/^status: (.*)$/m)[1], "done")
    assert.equal(git(["branch", "--list", "chore/synthetic"], root), "")
    await assert.rejects(readdir(created.worktree), { code: "ENOENT" })
    assert.deepEqual((await readdir(snapshotDirectory)).filter((name) => name.endsWith(".tar.gz")).length, 1)
  }, { checks: { check: "node -e 'process.exit(0)'", test: "node -e 'process.exit(0)'" } })
})

test("reviewed branch waits while main is dirty and merges on the next clean cycle", async () => {
  await withGitRepo(async ({ parent, root, git }) => {
    const { created } = await reviewedBranch({ parent, root, git })
    await writeFile(join(root, "pending-main-source.txt"), "uncommitted main edit\n")
    let snapshots = 0
    const snapshot = async () => { snapshots += 1 }
    const firstTime = Date.UTC(2026, 9, 28, 20, 0, 0)

    const first = await mergeReviewedQueue({
      repoRoot: root, slug: "synthetic", agentName: "helper-c", snapshot, now: () => firstTime,
    })
    assert.equal(first.merged, 0)
    assert.deepEqual(first.results[0], {
      slug: "synthetic", status: "reviewed", waiting_on: "main dirty", reason: "main dirty",
    })
    assert.equal((await readFile(join(root, "chores", "wip", "synthetic", "chore.yaml"), "utf8")).match(/^status: (.*)$/m)[1], "reviewed")
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "base\n")
    await readdir(created.worktree)
    assert.equal(snapshots, 0, "do not snapshot the dirty main tree")

    const eventsPath = join(root, "chores", "events.jsonl")
    const events = () => readFile(eventsPath, "utf8").then((text) => text.trim().split("\n").filter(Boolean).map(JSON.parse))
    assert.equal((await events()).filter((event) => event.title === "merge_waiting").length, 1)
    await mergeReviewedQueue({
      repoRoot: root, slug: "synthetic", agentName: "helper-c", snapshot, now: () => firstTime + 30 * 60_000,
    })
    assert.equal((await events()).filter((event) => event.title === "merge_waiting").length, 1, "log at most once per hour")

    git(["add", "pending-main-source.txt"])
    git(["commit", "-qm", "commit main baseline"])
    const last = await mergeReviewedQueue({
      repoRoot: root, slug: "synthetic", agentName: "helper-c", snapshot, now: () => firstTime + 31 * 60_000,
    })
    assert.equal(last.merged, 1)
    assert.equal(last.results[0].status, "done")
    assert.equal(snapshots, 1)
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "branch result\n")
  })
})

test("the single queue merges baseline worktrees, commits only changed files, and leaves main clean", async () => {
  await withGitRepo(async ({ parent, root, git }) => {
    await writeFile(join(root, "baseline-source.txt"), "baseline source\n")
    const created = await createChoreWorktree({ baseline: true,
      repoRoot: root, slug: "synthetic", worktreeRoot: join(parent, "qa-dashboard-worktrees"),
    })
    assert.equal(created.mode, "baseline")
    git(["add", "baseline-source.txt"])
    git(["commit", "-qm", "commit baseline before helper work"])
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "in_progress", agent: "helper-a" })
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "needs_review", agent: "helper-a" })
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "reviewed", agent: "helper-b" })
    await appendProgressEvent({
      event_type: "agent_profile_recorded", item_type: "agent", item_id: "helper-c", agent_name: "helper-c",
      pane_id: "w1:p3", profile: "claude-team", source_agent: "helper-c", summary: "explicit profile",
    }, { eventPath: join(root, "chores", "events.jsonl") })
    await writeFile(join(created.worktree, "tracked.txt"), "baseline helper result\n")
    await writeFile(join(created.worktree, "new-source.txt"), "new helper source\n")

    const result = await mergeReviewedQueue({ repoRoot: root, slug: "synthetic", agentName: "helper-c", snapshot: async () => {} })
    assert.equal(result.merged, 1)
    assert.equal(result.results[0].status, "done")
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "baseline helper result\n")
    assert.equal(await readFile(join(root, "new-source.txt"), "utf8"), "new helper source\n")
    const committedFiles = git(["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).split("\n").sort()
    assert.deepEqual(committedFiles, [
      "chores/wip/synthetic/chore.yaml", "new-source.txt", "tracked.txt",
    ])
    assert.match(git(["show", "-s", "--format=%s", "HEAD"]), /^chore\(synthetic\): merge baseline worktree$/)
    assert.match(git(["show", "-s", "--format=%B", "HEAD"]), /Co-Authored-By: Claude <noreply@anthropic.com>/)
    assert.equal(git(["status", "--porcelain", "--untracked-files=all"]), "")
  })
})

test("merge-chore-worktree is a thin user wrapper around the single queue", async () => {
  await withGitRepo(async ({ parent, root, git }) => {
    await writeFile(join(root, "baseline-source.txt"), "baseline source\n")
    const created = await createChoreWorktree({ baseline: true,
      repoRoot: root, slug: "synthetic", worktreeRoot: join(parent, "qa-dashboard-worktrees"),
    })
    git(["add", "baseline-source.txt"])
    git(["commit", "-qm", "commit baseline before helper work"])
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "in_progress", agent: "helper-a" })
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "needs_review", agent: "helper-a" })
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "reviewed", agent: "helper-b" })
    await writeFile(join(created.worktree, "tracked.txt"), "User approved result\n")
    const output = execFileSync(process.execPath, [mergeBaselineScript, "synthetic"], {
      cwd: root,
      env: { ...process.env, QA_DASHBOARD_ROOT: root },
      encoding: "utf8",
    })
    const result = JSON.parse(output.trim().split("\n").at(-1))
    assert.equal(result.merged, 1)
    assert.equal(result.results[0].status, "done")
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "User approved result\n")
    await assert.rejects(readdir(created.worktree), { code: "ENOENT" })
  })
})

test("baseline merge ignores other dirty chores/wip records and leaves them for the watcher", async () => {
  await withGitRepo(async ({ parent, root, git }) => {
    await writeFile(join(root, "baseline-source.txt"), "baseline source\n")
    const created = await createChoreWorktree({ baseline: true,
      repoRoot: root, slug: "synthetic", worktreeRoot: join(parent, "qa-dashboard-worktrees"),
    })
    git(["add", "baseline-source.txt"])
    git(["commit", "-qm", "commit baseline before helper work"])
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "in_progress", agent: "helper-a" })
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "needs_review", agent: "helper-a" })
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "reviewed", agent: "helper-b" })
    await writeFile(join(created.worktree, "tracked.txt"), "baseline helper result\n")
    await mkdir(join(root, "chores", "wip", "other"), { recursive: true })
    await writeFile(join(root, "chores", "wip", "other", "chore.yaml"), "status: in_progress\n")
    await writeFile(join(root, "chores", "wip", "other", "findings.md"), "review note\n")
    await writeFile(join(root, "chores", "wip", "other", "notes.txt"), "work note\n")

    const result = await mergeReviewedQueue({ repoRoot: root, slug: "synthetic", agentName: "helper-c", snapshot: async () => {} })
    assert.equal(result.results[0].status, "done")
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "baseline helper result\n")
    assert.equal(git(["show", "-s", "--format=%s", "HEAD"]), "chore(synthetic): merge baseline worktree")
    const remaining = git(["status", "--porcelain", "--untracked-files=all"]).split("\n").filter(Boolean)
    assert.ok(remaining.length >= 3)
    assert.ok(remaining.every((line) => line.slice(3).startsWith("chores/wip/other/")))
  })
})

test("baseline merge refuses unrelated main dirt without committing it", async () => {
  await withGitRepo(async ({ parent, root, git }) => {
    await writeFile(join(root, "baseline-source.txt"), "baseline source\n")
    const created = await createChoreWorktree({ baseline: true,
      repoRoot: root, slug: "synthetic", worktreeRoot: join(parent, "qa-dashboard-worktrees"),
    })
    git(["add", "baseline-source.txt"])
    git(["commit", "-qm", "commit baseline before helper work"])
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "in_progress", agent: "helper-a" })
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "needs_review", agent: "helper-a" })
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "reviewed", agent: "helper-b" })
    await writeFile(join(created.worktree, "tracked.txt"), "helper result\n")
    await writeFile(join(root, "unrelated-source.txt"), "keep this dirt\n")
    const before = git(["rev-parse", "HEAD"])

    const result = await mergeReviewedQueue({ repoRoot: root, slug: "synthetic", agentName: "helper-c", snapshot: async () => {} })
    assert.equal(result.results[0].waiting_on, "main dirty")
    assert.equal(git(["rev-parse", "HEAD"]), before)
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "base\n")
    assert.equal(await readFile(join(root, "unrelated-source.txt"), "utf8"), "keep this dirt\n")
    assert.equal((await readFile(join(root, "chores", "wip", "synthetic", "chore.yaml"), "utf8")).match(/^status: (.*)$/m)[1], "reviewed")
  })
})

test("baseline merge restores its source changes and blocks when checks fail", async () => {
  await withGitRepo(async ({ parent, root, git }) => {
    await writeFile(join(root, "baseline-source.txt"), "baseline source\n")
    const created = await createChoreWorktree({ baseline: true,
      repoRoot: root, slug: "synthetic", worktreeRoot: join(parent, "qa-dashboard-worktrees"),
    })
    git(["add", "baseline-source.txt"])
    git(["commit", "-qm", "commit baseline before helper work"])
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "in_progress", agent: "helper-a" })
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "needs_review", agent: "helper-a" })
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "reviewed", agent: "helper-b" })
    await writeFile(join(created.worktree, "tracked.txt"), "must roll back\n")
    const before = git(["rev-parse", "HEAD"])

    const result = await mergeReviewedQueue({ repoRoot: root, slug: "synthetic", agentName: "helper-c", snapshot: async () => {} })
    assert.equal(result.results[0].status, "blocked")
    assert.equal(git(["rev-parse", "HEAD"]), before)
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "base\n")
    const dirty = git(["status", "--porcelain", "--untracked-files=all"]).split("\n").filter(Boolean)
    assert.equal(dirty.length, 1)
    assert.ok(dirty[0].endsWith("chores/wip/synthetic/chore.yaml"))
    assert.equal((await readFile(join(root, "chores", "wip", "synthetic", "chore.yaml"), "utf8")).match(/^status: (.*)$/m)[1], "blocked")
  }, { checks: { check: "node -e 'process.exit(0)'", test: "node -e 'process.exit(1)'" } })
})

test("merge queue retry finalizes a branch already merged into main", async () => {
  await withGitRepo(async ({ parent, root, git }) => {
    const { created, snapshot } = await reviewedBranch({ parent, root, git })
    git(["merge", "--no-ff", "--no-edit", "chore/synthetic"])
    const mergedHead = git(["rev-parse", "HEAD"])
    const result = await mergeReviewedQueue({ repoRoot: root, slug: "synthetic", agentName: "helper-c", snapshot })
    assert.equal(result.merged, 1)
    assert.equal(result.results[0].status, "done")
    assert.equal(git(["rev-parse", "HEAD"]), mergedHead)
    assert.equal((await readFile(join(root, "chores", "wip", "synthetic", "chore.yaml"), "utf8")).match(/^status: (.*)$/m)[1], "done")
    assert.equal(git(["branch", "--list", "chore/synthetic"], root), "")
    await assert.rejects(readdir(created.worktree), { code: "ENOENT" })
  })
})

test("merge queue retry clears metadata after status and worktree cleanup already succeeded", async () => {
  await withGitRepo(async ({ parent, root, git }) => {
    const { created, snapshot } = await reviewedBranch({ parent, root, git })
    git(["merge", "--no-ff", "--no-edit", "chore/synthetic"])
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "done", agent: "helper-c" })
    git(["worktree", "remove", "--force", created.worktree])
    git(["branch", "-d", "chore/synthetic"])

    const result = await mergeReviewedQueue({ repoRoot: root, slug: "synthetic", agentName: "helper-d", snapshot })
    assert.equal(result.merged, 1)
    assert.equal(result.results[0].status, "done")
    const record = await readFile(join(root, "chores", "wip", "synthetic", "chore.yaml"), "utf8")
    assert.match(record, /^status: done$/m)
    assert.doesNotMatch(record, /^worktree:/m)
    assert.doesNotMatch(record, /^branch:/m)
  })
})

test("done-chore cleanup refuses stale metadata that points at another registered worktree", async () => {
  await withGitRepo(async ({ parent, root, git }) => {
    const created = await createBranchChore({ parent, root, git })
    const otherWorktree = join(parent, "other-worktree")
    git(["worktree", "add", "-b", "chore/other", otherWorktree, "main"])
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "needs_review", agent: "helper-a" })
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "reviewed", agent: "helper-b" })
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "done", agent: "helper-c" })
    const chorePath = join(root, "chores", "wip", "synthetic", "chore.yaml")
    const text = (await readFile(chorePath, "utf8")).replace(created.worktree, otherWorktree)
    await writeFile(chorePath, text)

    const result = await mergeReviewedQueue({ repoRoot: root, slug: "synthetic", agentName: "helper-d" })
    assert.equal(result.results[0].status, "done")
    assert.match(result.results[0].cleanup_warning, /worktree or branch cleanup/)
    assert.equal(git(["branch", "--show-current"], otherWorktree), "chore/other")
    await readdir(otherWorktree)
    assert.equal(git(["branch", "--list", "--format=%(refname:short)", "chore/other"], root), "chore/other")
  })
})

test("merge conflict leaves main untouched and hands the markers to a helper in the chore worktree", async () => {
  await withGitRepo(async ({ parent, root, git }) => {
    const { created, snapshot } = await reviewedBranch({ parent, root, git })
    await writeFile(join(root, "tracked.txt"), "main version\n")
    git(["add", "tracked.txt"])
    git(["commit", "-qm", "main change"])
    const mainHead = git(["rev-parse", "HEAD"])
    const result = await mergeReviewedQueue({ repoRoot: root, slug: "synthetic", agentName: "helper-c", snapshot })
    assert.equal(result.results[0].status, "rebase_resolve", result.results[0].reason)
    assert.deepEqual(result.results[0].conflicted, ["tracked.txt"])
    // Only chore records may land on main; the conflict itself changes no source.
    assert.deepEqual(git(["diff", "--name-only", mainHead, "HEAD"]).split("\n").filter((path) => path && !path.startsWith("chores/wip/")), [])
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "main version\n")
    assert.equal(git(["branch", "--list", "--format=%(refname:short)", "chore/synthetic"], root), "chore/synthetic")
    await readdir(created.worktree)
  })
})

test("failing main tests abort the merge and retain its branch", async () => {
  await withGitRepo(async ({ parent, root, git }) => {
    const { created, snapshot } = await reviewedBranch({ parent, root, git })
    await writeFile(join(root, "package.json"), JSON.stringify({
      private: true,
      scripts: { check: "node -e 'process.exit(0)'", test: "node -e 'process.exit(1)'" },
    }))
    git(["add", "package.json"])
    git(["commit", "-qm", "test failure setup"])
    const mainHead = git(["rev-parse", "HEAD"])
    const result = await mergeReviewedQueue({ repoRoot: root, slug: "synthetic", agentName: "helper-c", snapshot })
    assert.equal(result.results[0].status, "blocked", result.results[0].reason)
    // Only chore records may land on main; the failed merge itself changes no source.
    assert.deepEqual(git(["diff", "--name-only", mainHead, "HEAD"]).split("\n").filter((path) => path && !path.startsWith("chores/wip/")), [])
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "base\n")
    assert.equal(git(["branch", "--list", "--format=%(refname:short)", "chore/synthetic"], root), "chore/synthetic")
    assert.match(await readFile(join(root, "chores", "wip", "synthetic", "chore.yaml"), "utf8"), /^status: blocked$/m)
    await readdir(created.worktree)
  })
})
