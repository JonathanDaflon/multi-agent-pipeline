import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { readProgressEvents } from "../src/progress-board.mjs"

test("event log reader skips a partial trailing line left by a writer mid-append", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-event-log-read-"))
  try {
    const path = join(root, "events.jsonl")
    const complete = JSON.stringify({ event_id: "a", event_type: "progress", item_type: "chore", item_id: "x", summary: "ok" })
    await writeFile(path, `${complete}\n{"event_id":"b","event_type":"progr`)
    const events = await readProgressEvents(path)
    assert.deepEqual(events.map((event) => event.event_id), ["a"])

    await writeFile(path, `${complete}\n{"broken":\n`)
    await assert.rejects(readProgressEvents(path), /Invalid event record at line 2/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
