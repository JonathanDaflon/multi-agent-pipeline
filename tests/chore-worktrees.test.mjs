import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, mkdir, readFile, readlink, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createChoreWorktree, mergeBaselineChoreWorktree, mergeChoreWorktree } from "../src/chore-worktrees.mjs"
import { setChoreStatus } from "../src/chore-status.mjs"
import { stopChoreAction } from "../src/chore-control.mjs"
import { parseChoreRecord } from "../src/progress-board.mjs"

async function withRepo(run) {
  const parent = await mkdtemp(join(tmpdir(), "qa-chore-worktree-test-"))
  const root = join(parent, "qa-dashboard")
  await mkdir(join(root, "chores", "wip", "synthetic"), { recursive: true })
  const git = (args, cwd = root) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  git(["init", "-q"])
  git(["branch", "-M", "main"])
  git(["config", "user.name", "Test Worker"])
  git(["config", "user.email", "test@example.test"])
  await writeFile(join(root, ".gitignore"), "node_modules/\nignored.log\nchores/wip/*/.lock\nchores/wip/*/.lock.sqlite*\n")
  await writeFile(join(root, "tracked.txt"), "base\n")
  await writeFile(join(root, "chores", "wip", "synthetic", "chore.yaml"), `kind: chore
status: queued
blocked:
  waiting_on: null
request: Synthetic worktree test
`)
  git(["add", "."])
  git(["commit", "-qm", "temporary test baseline"])
  try { await run({ parent, root, git }) }
  finally { await rm(parent, { recursive: true, force: true }) }
}

test("create copies and stages main-tree baseline, then merge applies helper changes", async () => {
  await withRepo(async ({ parent, root, git }) => {
    await writeFile(join(root, "tracked.txt"), "main baseline\n")
    await mkdir(join(root, "untracked"), { recursive: true })
    await writeFile(join(root, "untracked", "baseline.txt"), "copied baseline\n")
    await writeFile(join(root, "ignored.log"), "must not copy\n")
    await mkdir(join(root, "node_modules"), { recursive: true })
    await writeFile(join(root, "node_modules", "package.txt"), "main modules\n")

    const worktreeRoot = join(parent, "qa-dashboard-worktrees")
    const created = await createChoreWorktree({ baseline: true, repoRoot: root, slug: "synthetic", worktreeRoot })
    assert.equal(created.worktree, join(await realpath(worktreeRoot), "synthetic"))
    assert.equal(git(["rev-parse", "--show-toplevel"], created.worktree), created.worktree)
    assert.match(git(["status", "--porcelain"], created.worktree), /^(M |A )/m)
    assert.equal(await readFile(join(created.worktree, "tracked.txt"), "utf8"), "main baseline\n")
    assert.equal(await readFile(join(created.worktree, "untracked", "baseline.txt"), "utf8"), "copied baseline\n")
    await assert.rejects(readFile(join(created.worktree, "ignored.log")), { code: "ENOENT" })
    assert.equal(await readlink(join(created.worktree, "node_modules")), await realpath(join(root, "node_modules")))
    assert.equal(git(["diff", "--", "tracked.txt"], created.worktree), "")
    assert.ok(git(["diff", "--cached", "--stat"], created.worktree).includes("tracked.txt"))

    const record = parseChoreRecord(await readFile(join(root, "chores", "wip", "synthetic", "chore.yaml"), "utf8"), "synthetic")
    assert.equal(record.worktree, created.worktree)
    assert.equal(record.worktree_baseline, created.baseline)

    git(["add", "tracked.txt", "untracked/baseline.txt"])
    git(["commit", "-qm", "commit baseline before merge"])

    await writeFile(join(created.worktree, "tracked.txt"), "helper result\n")
    await writeFile(join(created.worktree, "helper-added.txt"), "helper addition\n")
    git(["add", "helper-added.txt", "tracked.txt"], created.worktree)
    const merged = await mergeChoreWorktree({ repoRoot: root, slug: "synthetic" })
    assert.equal(merged.changed, true)
    assert.equal(merged.removed, false)
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "helper result\n")
    assert.equal(await readFile(join(root, "helper-added.txt"), "utf8"), "helper addition\n")
    assert.equal(await readFile(join(root, "untracked", "baseline.txt"), "utf8"), "copied baseline\n")
    await readdir(created.worktree)
  })
})

test("merge rejects conflicts without changing the main tree", async () => {
  await withRepo(async ({ parent, root, git }) => {
    await writeFile(join(root, "tracked.txt"), "shared baseline\n")
    const created = await createChoreWorktree({ baseline: true,
      repoRoot: root,
      slug: "synthetic",
      worktreeRoot: join(parent, "qa-dashboard-worktrees"),
    })
    git(["add", "tracked.txt"])
    git(["commit", "-qm", "commit baseline before merge"])
    await writeFile(join(created.worktree, "tracked.txt"), "helper version\n")
    await writeFile(join(root, "tracked.txt"), "main version\n")
    git(["add", "tracked.txt"])
    git(["commit", "-qm", "main change after baseline"])

    await assert.rejects(mergeChoreWorktree({ repoRoot: root, slug: "synthetic" }), /does not apply cleanly/)
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "main version\n")
    await readdir(created.worktree)
  })
})

test("merge keeps worktrees by default and removes only with explicit remove", async () => {
  await withRepo(async ({ parent, root, git }) => {
    await writeFile(join(root, "pending-main-source.txt"), "baseline mode\n")
    const created = await createChoreWorktree({ baseline: true,
      repoRoot: root,
      slug: "synthetic",
      worktreeRoot: join(parent, "qa-dashboard-worktrees"),
    })
    git(["add", "pending-main-source.txt"])
    git(["commit", "-qm", "commit baseline before merge"])
    await writeFile(join(created.worktree, "helper-added.txt"), "helper addition\n")
    await mergeChoreWorktree({ repoRoot: root, slug: "synthetic" })
    await readdir(created.worktree)

    git(["add", "helper-added.txt"])
    git(["commit", "-qm", "commit merged low-level result"])

    const removed = await mergeChoreWorktree({ repoRoot: root, slug: "synthetic", remove: true })
    assert.equal(removed.removed, true)
    await assert.rejects(readdir(created.worktree), { code: "ENOENT" })
    const record = await readFile(join(root, "chores", "wip", "synthetic", "chore.yaml"), "utf8")
    assert.doesNotMatch(record, /^worktree(?:_baseline)?:/m)
    assert.equal(git(["status", "--porcelain"], root).includes("chore.yaml"), false)
  })
})

test("stop and restart reuse the existing worktree and keep its changes", async () => {
  await withRepo(async ({ parent, root }) => {
    const created = await createChoreWorktree({ baseline: true,
      repoRoot: root,
      slug: "synthetic",
      worktreeRoot: join(parent, "qa-dashboard-worktrees"),
    })
    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "in_progress", agent: "helper-a" })
    await writeFile(join(created.worktree, "tracked.txt"), "work preserved across stop\n")
    const stopped = await stopChoreAction({
      chore: { slug: "synthetic", status: "in_progress" },
      stopWorker: async () => "helper-a",
      setStatus: (slug, status) => setChoreStatus({ repoRoot: root, slug, status, agent: "helper-a" }),
    })
    assert.equal(stopped.status, "queued")

    await setChoreStatus({ repoRoot: root, slug: "synthetic", status: "in_progress", agent: "helper-b" })
    const restarted = await createChoreWorktree({ baseline: true, repoRoot: root, slug: "synthetic" })
    assert.equal(restarted.reused, true)
    assert.equal(restarted.worktree, created.worktree)
    assert.equal(await readFile(join(restarted.worktree, "tracked.txt"), "utf8"), "work preserved across stop\n")
  })
})

test("merge accepts hand-created staged-baseline layout without metadata", async () => {
  await withRepo(async ({ parent, root, git }) => {
    await writeFile(join(root, "tracked.txt"), "staged baseline\n")
    const created = await createChoreWorktree({ baseline: true,
      repoRoot: root,
      slug: "synthetic",
      worktreeRoot: join(parent, "qa-dashboard-worktrees"),
    })
    const chorePath = join(root, "chores", "wip", "synthetic", "chore.yaml")
    const chore = (await readFile(chorePath, "utf8")).replace(/^worktree_baseline:.*\n/m, "")
    await writeFile(chorePath, chore)
    await writeFile(join(created.worktree, "tracked.txt"), "hand-layout helper change\n")
    git(["add", "tracked.txt"])
    git(["commit", "-qm", "commit baseline before merge"])

    await mergeChoreWorktree({ repoRoot: root, slug: "synthetic" })
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "hand-layout helper change\n")
  })
})

test("baseline merge refuses unrelated main dirt without applying helper changes", async () => {
  await withRepo(async ({ parent, root, git }) => {
    await writeFile(join(root, "tracked.txt"), "baseline\n")
    const created = await createChoreWorktree({ baseline: true,
      repoRoot: root,
      slug: "synthetic",
      worktreeRoot: join(parent, "qa-dashboard-worktrees"),
    })
    git(["add", "tracked.txt"])
    git(["commit", "-qm", "commit baseline"])
    await writeFile(join(created.worktree, "tracked.txt"), "helper result\n")
    await writeFile(join(root, "unrelated.txt"), "unrelated dirt\n")

    await assert.rejects(mergeBaselineChoreWorktree({ repoRoot: root, slug: "synthetic", runCheck: async () => {} }), /unrelated uncommitted changes/)
    assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "baseline\n")
    assert.equal(await readFile(join(root, "unrelated.txt"), "utf8"), "unrelated dirt\n")
  })
})

test("a chore on main branches from the committed HEAD even when main has unrelated uncommitted changes", async () => {
  await withRepo(async ({ parent, root, git }) => {
    await writeFile(join(root, "tracked.txt"), "someone else's uncommitted edit\n")
    await writeFile(join(root, "untracked-elsewhere.txt"), "not part of this chore\n")
    const worktreeRoot = join(parent, "qa-dashboard-worktrees")
    const created = await createChoreWorktree({ repoRoot: root, slug: "synthetic", worktreeRoot })
    assert.equal(created.mode, "branch")
    assert.equal(created.branch, "chore/synthetic")
    assert.equal(await readFile(join(created.worktree, "tracked.txt"), "utf8"), "base\n")
    await assert.rejects(readFile(join(created.worktree, "untracked-elsewhere.txt"), "utf8"), { code: "ENOENT" })
    assert.equal(git(["branch", "--show-current"]), "main")
  })
})
