import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fieldValue, list, parseChoreRecord, read, setFields, write } from "../src/core/chore-record.mjs"

const RECORD = `kind: chore
scope: qa-dashboard
created_at: "2026-10-28T10:00:00Z"
status: queued
blocked:
  waiting_on: null
request: >-
  First line of the request
  second line with "quotes" and a colon: here
future_field: kept as written
profile: "opencode"
model: "openai/gpt-6-luna"
`

async function withWip(run) {
  const parent = await mkdtemp(join(tmpdir(), "qa-record-module-"))
  try {
    const wip = join(parent, "chores", "wip")
    await mkdir(join(wip, "alpha"), { recursive: true })
    await writeFile(join(wip, "alpha", "chore.yaml"), RECORD)
    await run(wip)
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}

test("quoted and folded values read back exactly", () => {
  assert.equal(fieldValue(RECORD, "profile"), "opencode")
  assert.equal(fieldValue(RECORD, "status"), "queued")
  const record = parseChoreRecord(RECORD, "alpha")
  assert.equal(record.request, 'First line of the request second line with "quotes" and a colon: here')
  assert.equal(fieldValue(RECORD, "missing"), null)
})

test("setFields round-trips a quoted value and keeps unknown fields as written", () => {
  const updated = setFields(RECORD, { review_policy: 'strict: "quoted" value' })
  assert.equal(fieldValue(updated, "review_policy"), 'strict: "quoted" value')
  assert.match(updated, /^future_field: kept as written$/m)
  assert.equal(setFields(updated, { review_policy: 'strict: "quoted" value' }), updated)
})

test("a folded request survives a status change unchanged", () => {
  const updated = setFields(RECORD, { status: "in_progress" })
  assert.match(updated, /^status: in_progress$/m)
  assert.equal(parseChoreRecord(updated, "alpha").request, parseChoreRecord(RECORD, "alpha").request)
})

test("a new field lands above request, so the request stays the last field", () => {
  const updated = setFields(RECORD, { addendum: "Use the hub route" })
  const lines = updated.split("\n")
  assert.ok(lines.indexOf("addendum: \"Use the hub route\"") < lines.indexOf("request: >-"))
})

test("waiting_on is written under blocked and reads back as null when cleared", () => {
  const blocked = setFields(RECORD, { waiting_on: "task-master" })
  assert.equal(parseChoreRecord(blocked, "alpha").waiting_on, "task-master")
  const cleared = setFields(blocked, { waiting_on: null })
  assert.equal(parseChoreRecord(cleared, "alpha").waiting_on, null)
})

test("read, write, and list go through the one record module", async () => {
  await withWip(async (wip) => {
    assert.equal((await read(wip, "alpha")).status, "queued")
    assert.equal(await read(wip, "missing"), null)
    await write(wip, "alpha", { status: "in_progress", owner: "chore-2" })
    assert.equal((await read(wip, "alpha")).status, "in_progress")
    assert.equal((await list(wip)).length, 1)
    assert.match(await readFile(join(wip, "alpha", "chore.yaml"), "utf8"), /^future_field: kept as written$/m)
  })
})
