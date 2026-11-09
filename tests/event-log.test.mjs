import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  appendEvent,
  createUnknownTypeReporter,
  parseEventLine,
  readCursor,
  readEvents,
  tail,
  tailSpacingMs,
  writeCursor,
} from "../src/core/event-log.mjs"

async function withLog(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-event-log-"))
  try {
    await mkdir(join(root, "chores"), { recursive: true })
    await run({ root, eventPath: join(root, "chores", "events.jsonl"), stateDir: join(root, "state") })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function writeLines(eventPath, lines) {
  await writeFile(eventPath, lines.map((line) => `${line}\n`).join(""))
}

test("the one parser normalizes a v1 progress record", () => {
  const event = parseEventLine(JSON.stringify({
    event_type: "progress", item_id: "chore-a", source_agent: "helper-a", summary: "working", status: "in_progress",
  }))
  assert.equal(event.work_id, "chore-a")
  assert.equal(event.work_type, "unknown")
  assert.equal(event.source_agent, "helper-a")
  assert.equal(event.status, "in_progress")
  assert.deepEqual(event.changed_files, [])
})

test("agent status records keep their state and drop chore status fields", () => {
  const event = parseEventLine(JSON.stringify({
    event_type: "agent_status_changed", item_type: "agent", item_id: "w1:p2", herdr_status: "working", status: "working",
  }))
  assert.equal(event.agent_state, "active")
  assert.equal(event.herdr_status, "working")
  assert.equal("status" in event, false)
})

test("a partial last line is skipped and a bad complete line is an error", async () => {
  await withLog(async ({ eventPath }) => {
    await writeFile(eventPath, `${JSON.stringify({ event_id: "one", event_type: "progress", item_id: "a" })}\n{"event_id":"two"`)
    const events = await readEvents(eventPath)
    assert.deepEqual(events.map((event) => event.event_id), ["one"])

    await writeFile(eventPath, "not json\n{\"event_id\":\"x\"}\n")
    await assert.rejects(readEvents(eventPath), /Invalid event record at line 1/)
  })
})

test("unknown event types are kept and reported once", async () => {
  await withLog(async ({ eventPath }) => {
    await writeLines(eventPath, [
      JSON.stringify({ event_id: "m1", event_type: "mystery", item_id: "x" }),
      JSON.stringify({ event_id: "m2", event_type: "mystery", item_id: "y" }),
      JSON.stringify({ event_id: "p1", event_type: "progress", item_id: "x" }),
    ])
    const messages = []
    const events = await readEvents(eventPath, { reportUnknown: createUnknownTypeReporter((text) => messages.push(text)) })
    assert.deepEqual(events.map((event) => event.event_id), ["m1", "m2", "p1"])
    assert.equal(messages.length, 1)
    assert.match(messages[0], /unknown event_type mystery/)
  })
})

test("readEvents filters by cursor, item, actor and type", async () => {
  await withLog(async ({ eventPath }) => {
    await writeLines(eventPath, [
      JSON.stringify({ event_id: "1", event_type: "progress", item_id: "chore-a", source_agent: "helper-a" }),
      JSON.stringify({ event_id: "2", event_type: "work_completed", item_id: "chore-a", source_agent: "helper-b" }),
      JSON.stringify({ event_id: "3", event_type: "progress", item_id: "chore-b", source_agent: "helper-a" }),
    ])
    assert.deepEqual((await readEvents(eventPath, { after: "1" })).map((event) => event.event_id), ["2", "3"])
    assert.deepEqual((await readEvents(eventPath, { after: "missing" })).map((event) => event.event_id), ["1", "2", "3"])
    assert.deepEqual((await readEvents(eventPath, { item: "chore-a" })).map((event) => event.event_id), ["1", "2"])
    assert.deepEqual((await readEvents(eventPath, { actor: "helper-a" })).map((event) => event.event_id), ["1", "3"])
    assert.deepEqual((await readEvents(eventPath, { types: ["work_completed"] })).map((event) => event.event_id), ["2"])
  })
})

test("a missing log reads as empty", async () => {
  await withLog(async ({ root }) => {
    assert.deepEqual(await readEvents(join(root, "chores", "absent.jsonl")), [])
  })
})

test("cursors are stored per reader name in the state dir", async () => {
  await withLog(async ({ stateDir }) => {
    assert.equal(await readCursor("task-master", { stateDir }), null)
    await writeCursor("task-master", "evt-9", { stateDir })
    assert.equal(await readCursor("task-master", { stateDir }), "evt-9")
    assert.equal(await readCursor("helper-a-chore-a", { stateDir }), null)
  })
})

test("appendEvent writes one line that readEvents returns", async () => {
  await withLog(async ({ eventPath }) => {
    await appendEvent({ event_id: "e1", event_type: "progress", item_id: "a" }, { eventPath })
    const text = await readFile(eventPath, "utf8")
    assert.equal(text, `${JSON.stringify({ event_id: "e1", event_type: "progress", item_id: "a" })}\n`)
    assert.equal((await readEvents(eventPath))[0].event_id, "e1")
  })
})

test("tail spacing never drops below the 10 second minimum", () => {
  assert.equal(tailSpacingMs(20), 10_000)
  assert.equal(tailSpacingMs(0), 10_000)
  assert.equal(tailSpacingMs(undefined), 10_000)
  assert.equal(tailSpacingMs(30_000), 30_000)
})

test("tail delivers only events appended after it starts, spaced reads", async () => {
  await withLog(async ({ eventPath }) => {
    await writeLines(eventPath, [JSON.stringify({ event_id: "old", event_type: "progress", item_id: "a" })])
    const seen = []
    // A smaller value is clamped to the 10 second minimum, so this waits for up to two spaced reads.
    const handle = await tail({ eventPath, minIntervalMs: 20, onEvent: (event) => seen.push(event.event_id) })
    assert.equal(handle.cursor(), "old")
    await appendEvent({ event_id: "new-1", event_type: "progress", item_id: "a" }, { eventPath })
    await appendEvent({ event_id: "new-2", event_type: "progress", item_id: "a" }, { eventPath })
    const deadline = Date.now() + 15_000
    while (seen.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25))
    handle.stop()
    assert.deepEqual(seen, ["new-1", "new-2"])
  })
})
