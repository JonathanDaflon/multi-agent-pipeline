import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { buildMyPlate } from "../scripts/my-plate.mjs"

const SCRIPT = resolve(new URL("../scripts/my-plate.mjs", import.meta.url).pathname)

async function withRoot(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-my-plate-"))
  try {
    await mkdir(join(root, "tasks"), { recursive: true })
    await mkdir(join(root, "chores", "wip"), { recursive: true })
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function task(root, id, status, title = "") {
  const directory = join(root, "tasks", id)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "task.yaml"), [
    "kind: task",
    `status: ${JSON.stringify(status)}`,
    `title: ${JSON.stringify(title)}`,
    "resolution_notes: must not be read into output",
    "",
  ].join("\n"))
}

async function chore(root, slug, status, createdAt = "2026-01-01T00:00:00Z") {
  const directory = join(root, "chores", "wip", slug)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "chore.yaml"), [
    "kind: chore",
    `status: ${status}`,
    `created_at: "${createdAt}"`,
    "request: This private request must not appear.",
    "",
  ].join("\n"))
}

test("my plate orders finished work, active work, and the next queued chore", async () => {
  await withRoot(async (root) => {
    await task(root, "task-approved", "approved", "Finished summary")
    await task(root, "task-review", "ready_for_review", "Review summary")
    await task(root, "task-working", "working", "Current summary")
    await task(root, "task-published", "published", "Skip published")
    await chore(root, "current-chore", "in_progress")
    await chore(root, "next-later", "queued", "2026-02-01T00:00:00Z")
    await chore(root, "next-first", "queued", "2026-01-01T00:00:00Z")
    await chore(root, "done-chore", "done")

    const result = await buildMyPlate(root)
    assert.equal(result.bullets.length, 5)
    assert.match(result.bullets[0], /I finished Finished summary; it is waiting for a PR/)
    assert.match(result.bullets[1], /I am on the process to open the PR for Review summary/)
    assert.match(result.bullets[2], /I am working on Current summary/)
    assert.match(result.bullets[3], /I am working on current chore/)
    assert.match(result.bullets[4], /Next, I will work on next first/)
    assert.doesNotMatch(result.bullets.join("\n"), /published|private request|must not be read/)
  })
})

test("my plate falls back to folder names, escapes markup, and emits one safe empty bullet", async () => {
  await withRoot(async (root) => {
    await task(root, "task-no-title", "working")
    await task(root, "task-markup", "approved", "Build <tool> & ship")
    const result = await buildMyPlate(root)
    assert.match(result.bullets[0], /Build &lt;tool&gt; &amp; ship/)
    assert.match(result.bullets[1], /task-no-title/)

    await rm(join(root, "tasks"), { recursive: true, force: true })
    assert.deepEqual((await buildMyPlate(root)).bullets, ["• I have no active items or chores queued."])
  })
})

test("my plate CLI text output stays plain and --json returns the bullets", async () => {
  await withRoot(async (root) => {
    await task(root, "task-one", "approved", "A task")
    const env = { ...process.env, QA_DASHBOARD_ROOT: root }
    const text = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", env })
    assert.equal(text.status, 0, text.stderr)
    assert.equal(text.stdout, "• I finished A task; it is waiting for a PR.\n")
    assert.doesNotMatch(text.stdout, /^#+/m)

    const json = spawnSync(process.execPath, [SCRIPT, "--json"], { encoding: "utf8", env })
    assert.equal(json.status, 0, json.stderr)
    assert.deepEqual(JSON.parse(json.stdout), { bullets: ["• I finished A task; it is waiting for a PR."] })
  })
})
