import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
import test from "node:test"
import { commitChoreRecords } from "../src/chore-record-auto-commit.mjs"

function git(repo, ...args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim()
}

async function withRepo(run) {
  const repo = await mkdtemp(join(tmpdir(), "qa-chore-record-commit-"))
  try {
    await mkdir(join(repo, "chores", "wip", "first"), { recursive: true })
    await writeFile(join(repo, ".gitignore"), "chores/.merge.lock\n")
    await writeFile(join(repo, "README.md"), "base\n")
    await writeFile(join(repo, "chores", "wip", "first", "chore.yaml"), "status: queued\n")
    git(repo, "init", "-q", "--initial-branch=main")
    git(repo, "config", "user.name", "Test")
    git(repo, "config", "user.email", "test@example.invalid")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "initial")
    await run({ repo })
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
}

test("watcher commits only chores/wip records with the fixed message and no push", async () => {
  await withRepo(async ({ repo }) => {
    await writeFile(join(repo, "chores", "wip", "first", "chore.yaml"), "status: needs_review\n")
    await writeFile(join(repo, "chores", "wip", "first", "findings.md"), "review notes\n")
    await mkdir(join(repo, "chores", "wip", "second"), { recursive: true })
    await writeFile(join(repo, "chores", "wip", "second", "notes.txt"), "new chore notes\n")

    const result = await commitChoreRecords({ repoRoot: repo })
    assert.equal(result.status, "committed")
    assert.equal(git(repo, "log", "-1", "--format=%s"), "chore: commit chore records")
    assert.deepEqual(git(repo, "show", "--format=", "--name-only", "HEAD").split("\n").filter(Boolean).sort(), [
      "chores/wip/first/chore.yaml",
      "chores/wip/first/findings.md",
      "chores/wip/second/notes.txt",
    ])
    assert.equal(git(repo, "remote"), "")
  })
})

test("record commit skips when any non-record path is dirty", async () => {
  await withRepo(async ({ repo }) => {
    const head = git(repo, "rev-parse", "HEAD")
    await writeFile(join(repo, "chores", "wip", "first", "chore.yaml"), "status: reviewed\n")
    await writeFile(join(repo, "README.md"), "source change\n")

    const result = await commitChoreRecords({ repoRoot: repo })
    assert.deepEqual(result, { status: "skipped", reason: "main-dirty", files: ["README.md"] })
    assert.equal(git(repo, "rev-parse", "HEAD"), head)
    assert.ok(git(repo, "status", "--porcelain").includes("chores/wip/first/chore.yaml"))
  })
})

test("record commit skips while a merge holds the lock", async () => {
  await withRepo(async ({ repo }) => {
    const head = git(repo, "rev-parse", "HEAD")
    await writeFile(join(repo, "chores", "wip", "first", "chore.yaml"), "status: reviewed\n")
    await writeFile(join(repo, "chores", ".merge.lock"), `${process.pid}\n`)

    const result = await commitChoreRecords({ repoRoot: repo })
    assert.deepEqual(result, { status: "skipped", reason: "merge-lock" })
    assert.equal(git(repo, "rev-parse", "HEAD"), head)
  })
})
