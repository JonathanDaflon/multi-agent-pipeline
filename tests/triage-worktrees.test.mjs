import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { renderTable, triageWorktrees } from "../scripts/triage-worktrees.mjs"

test("triage classifies merged_stale, done_unmerged, active, queued, blocked and orphans", async () => {
  const parent = await mkdtemp(join(tmpdir(), "qa-triage-test-"))
  const root = join(parent, "qa-dashboard")
  const worktrees = join(parent, "qa-dashboard-worktrees")
  const git = (args, cwd = root) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  try {
    await mkdir(root, { recursive: true })
    await mkdir(worktrees, { recursive: true })
    git(["init", "-q"])
    git(["branch", "-M", "main"])
    git(["config", "user.name", "Test"])
    git(["config", "user.email", "t@example.test"])
    await writeFile(join(root, "a.txt"), "one\n")
    await writeFile(join(root, "b.txt"), "two\n")
    git(["add", "."])
    git(["commit", "-qm", "base"])
    const baseline = git(["rev-parse", "HEAD^{tree}"])

    const slugs = {}
    const addChore = async (slug, status, { worktree = null, extra = "" } = {}) => {
      const dir = join(root, "chores", "wip", slug)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, "chore.yaml"), [
        "kind: chore", `status: ${status}`, "agent: chore-1", "blocked:",
        `  waiting_on: ${status === "blocked" ? "task-master" : "null"}`, `request: ${slug}`,
        ...(worktree ? [`worktree: "${worktree}"`, `worktree_baseline: "${baseline}"`, 'worktree_mode: "baseline"'] : []), extra, "",
      ].join("\n"))
      slugs[slug] = worktree
    }
    const addWorktree = async (path, edit) => {
      git(["worktree", "add", "--detach", path, "HEAD"])
      await edit?.(path)
    }

    await addWorktree(join(worktrees, "merged-one"), (p) => writeFile(join(p, "a.txt"), "one changed\n"))
    await addChore("merged-one", "done", { worktree: join(worktrees, "merged-one") })
    await addWorktree(join(worktrees, "lost-one"), (p) => writeFile(join(p, "new.txt"), "only here\n"))
    await addChore("lost-one", "done", { worktree: join(worktrees, "lost-one") })
    await addWorktree(join(worktrees, "busy-one"), (p) => writeFile(join(p, "b.txt"), "wip\n"))
    await addChore("busy-one", "in_progress", { worktree: join(worktrees, "busy-one") })
    await addWorktree(join(worktrees, "blocked-one"))
    await addChore("blocked-one", "blocked", { worktree: join(worktrees, "blocked-one") })
    await addWorktree(join(worktrees, "waiting-one"))
    await addChore("waiting-one", "queued", { worktree: join(worktrees, "waiting-one") })
    // Nested older copy of a chore that now has a newer worktree.
    await mkdir(join(worktrees, "merged-one-rebase"))
    await addWorktree(join(worktrees, "merged-one-rebase", "merged-one"))
    // Directory with no chore record.
    await addWorktree(join(worktrees, "no-record"))

    // Main already holds the merged-one change (uncommitted in main's tree).
    await writeFile(join(root, "a.txt"), "one changed\n")

    const before = git(["status", "--porcelain"])
    const report = await triageWorktrees({ repo: root, worktrees })
    const by = Object.fromEntries(report.entries.map((e) => [e.relative, e]))

    assert.equal(by["merged-one"].class, "merged_stale")
    assert.deepEqual(by["merged-one"].own_files.map((f) => [f.path, f.state]), [["a.txt", "identical"]])
    assert.equal(by["lost-one"].class, "done_unmerged")
    assert.deepEqual(by["lost-one"].own_files.map((f) => [f.path, f.state]), [["new.txt", "missing"]])
    assert.equal(by["busy-one"].class, "active")
    assert.equal(by["blocked-one"].class, "active")
    assert.equal(by["blocked-one"].waiting_on, "task-master")
    assert.equal(by["waiting-one"].class, "queued_unstarted")
    assert.equal(by["merged-one-rebase/merged-one"].class, "orphan")
    assert.equal(by["no-record"].class, "orphan")
    assert.equal(report.totals.orphan, 2)
    assert.match(renderTable(report), /lost-one \[done_unmerged\]/)
    // Read only: main status is unchanged by the triage.
    assert.equal(git(["status", "--porcelain"]), before)
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test("triage never calls a diverged or baseline-less worktree merged_stale", async () => {
  const parent = await mkdtemp(join(tmpdir(), "qa-triage-test-"))
  const root = join(parent, "qa-dashboard")
  const worktrees = join(parent, "qa-dashboard-worktrees")
  const git = (args, cwd = root) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  try {
    await mkdir(join(root, "chores", "wip", "diverged"), { recursive: true })
    await mkdir(join(root, "chores", "wip", "cleared"), { recursive: true })
    await mkdir(worktrees, { recursive: true })
    git(["init", "-q"]); git(["branch", "-M", "main"])
    git(["config", "user.name", "Test"]); git(["config", "user.email", "t@example.test"])
    await writeFile(join(root, "a.txt"), "one\n")
    git(["add", "."]); git(["commit", "-qm", "base"])
    const baseline = git(["rev-parse", "HEAD^{tree}"])
    for (const slug of ["diverged", "cleared"]) git(["worktree", "add", "--detach", join(worktrees, slug), "HEAD"])
    await writeFile(join(worktrees, "diverged", "a.txt"), "chore\n")
    await writeFile(join(root, "chores", "wip", "diverged", "chore.yaml"),
      `kind: chore\nstatus: done\nrequest: x\nworktree: "${join(worktrees, "diverged")}"\nworktree_baseline: "${baseline}"\n`)
    await writeFile(join(root, "chores", "wip", "cleared", "chore.yaml"), "kind: chore\nstatus: done\nrequest: x\n")
    await writeFile(join(root, "a.txt"), "main moved on\n")
    const by = Object.fromEntries((await triageWorktrees({ repo: root, worktrees })).entries.map((e) => [e.relative, e]))
    assert.equal(by.diverged.class, "done_unmerged")
    assert.equal(by.diverged.own_files[0].state, "diverged")
    assert.equal(by.cleared.class, "unknown")
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})
