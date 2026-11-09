import assert from "node:assert/strict"
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createProgressFileWatcher } from "../src/progress-file-watcher.mjs"

const waitFor = async (predicate, message) => {
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(message)
}

test("progress watcher pushes event appends and chore folder and record changes", async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), "qa-progress-push-"))
  const chores = join(repoRoot, "chores")
  const wip = join(chores, "wip")
  const events = join(chores, "events.jsonl")
  const existingChore = join(wip, "existing")
  await mkdir(existingChore, { recursive: true })
  await writeFile(events, "")
  await writeFile(join(existingChore, "chore.yaml"), "status: queued\n")
  const changes = []
  const watcher = createProgressFileWatcher({ repoRoot, onChange: () => changes.push(Date.now()) })
  try {
    await appendFile(events, '{"event_type":"progress"}\n')
    await waitFor(() => changes.length >= 1, "event append did not push a change")

    const beforeExistingEdit = changes.length
    await writeFile(join(existingChore, "chore.yaml"), "status: in_progress\n")
    await waitFor(() => changes.length > beforeExistingEdit, "existing chore.yaml edit did not push a change")

    const beforeNewChore = changes.length
    const newChore = join(wip, "new-chore")
    await mkdir(newChore)
    await writeFile(join(newChore, "chore.yaml"), "status: queued\n")
    await waitFor(() => changes.length > beforeNewChore, "new chore folder did not push a change")

    const beforeNewChoreEdit = changes.length
    await writeFile(join(newChore, "chore.yaml"), "status: in_progress\n")
    await waitFor(() => changes.length > beforeNewChoreEdit, "new chore folder was not watched after creation")
  } finally {
    await watcher.close()
    await rm(repoRoot, { recursive: true, force: true })
  }
})
