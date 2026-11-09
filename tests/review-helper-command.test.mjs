import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { readNextHelperAction } from "../src/helper-loop.mjs"
import { appendProgressEvent } from "../src/progress-events.mjs"
import { DEFAULT_SEATS } from "../src/core/seats.mjs"

async function withReviewRepo(run, { mode = "baseline", changed = {} } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "qa-review-command-"))
  const root = join(parent, "qa-dashboard")
  const worktree = root
  const slug = "review-scope"
  const branch = `chore/${slug}`
  const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
  try {
    await mkdir(join(root, "chores", "wip", slug), { recursive: true })
    await mkdir(join(root, "tests"), { recursive: true })
    await mkdir(join(root, "src"), { recursive: true })
    await mkdir(join(root, "scripts"), { recursive: true })
    await mkdir(join(root, "config"), { recursive: true })
    await writeFile(join(root, ".gitignore"), "chores/events.jsonl\n")
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "synthetic-review", private: true }))
    await writeFile(join(root, "config", "seats.json"), JSON.stringify(DEFAULT_SEATS))
    await writeFile(join(root, "tracked.txt"), "base\n")
    const metadata = [
      "kind: chore",
      'created_at: "2026-10-27T00:00:00Z"',
      "status: needs_review",
      "blocked:",
      "  waiting_on: null",
      "request: Synthetic review command",
      `worktree: "${worktree}"`,
      `worktree_mode: ${mode}`,
      ...(mode === "branch" ? [`branch: ${branch}`] : []),
      "",
    ].join("\n")
    await writeFile(join(root, "chores", "wip", slug, "chore.yaml"), metadata)
    await writeFile(join(root, "chores", "events.jsonl"), "")
    git(["init", "-q"])
    git(["config", "user.name", "Review Test"])
    git(["config", "user.email", "review-test@example.test"])
    git(["add", "."])
    git(["commit", "-qm", "synthetic baseline"])
    git(["branch", "-M", "main"])
    if (mode === "branch") git(["checkout", "-qb", branch])

    for (const [path, contents] of Object.entries(changed)) {
      const fullPath = join(root, path)
      await mkdir(join(fullPath, ".."), { recursive: true })
      await writeFile(fullPath, contents)
    }
    if (mode === "branch") {
      git(["add", ...Object.keys(changed)])
      git(["commit", "-qm", "synthetic chore change"])
    } else {
      git(["add", ...Object.keys(changed)])
    }
    await appendProgressEvent({
      event_type: "chore_status_changed",
      item_type: "chore",
      item_id: slug,
      work_id: slug,
      work_type: "chore",
      source_agent: "author",
      agent: "author",
      from_status: "in_progress",
      status: "needs_review",
      summary: "submitted",
    }, { eventPath: join(root, "chores", "events.jsonl") })
    await run({ root, mode, branch })
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}

const changedModules = {
  "src/widget.mjs": "export const value = 1\n",
  "scripts/tool.mjs": "export const tool = true\n",
  "tests/widget.test.mjs": 'import "../src/widget.mjs"\n',
  "tests/widget-consumer.test.mjs": 'import { value } from "../src/widget.mjs"\nvoid value\n',
  "tests/tool.test.mjs": 'import "../scripts/tool.mjs"\n',
}

for (const mode of ["baseline", "branch"]) {
  test(`helper-next prints scoped check tests for ${mode} worktrees`, async () => {
    await withReviewRepo(async ({ root, branch }) => {
      const action = await readNextHelperAction({ repoRoot: root, agentName: "reviewer" })
      assert.equal(action.action, "review")
      assert.equal(action.commands.check,
        `cd ${root} && npm run check && node --test tests/tool.test.mjs tests/widget-consumer.test.mjs tests/widget.test.mjs`)
    }, { mode, changed: changedModules })
  })
}

test("helper-next falls back to the full suite when changed code has no matching tests", async () => {
  await withReviewRepo(async ({ root }) => {
    const action = await readNextHelperAction({ repoRoot: root, agentName: "reviewer" })
    assert.equal(action.commands.check, `cd ${root} && npm run check && npm test`)
  }, { changed: { "src/untested.mjs": "export const noTest = true\n" } })
})

test("docs and chore metadata do not force a full-suite review", async () => {
  await withReviewRepo(async ({ root }) => {
    const action = await readNextHelperAction({ repoRoot: root, agentName: "reviewer" })
    assert.equal(action.commands.check, `cd ${root} && npm run check && node --test tests/widget.test.mjs`)
  }, { changed: {
    "docs/changes/example.md": "Documentation only.\n",
    "chores/wip/other/chore.yaml": "status: queued\n",
    "src/widget.mjs": "export const value = 1\n",
    "tests/widget.test.mjs": 'import "../src/widget.mjs"\n',
  } })
})
