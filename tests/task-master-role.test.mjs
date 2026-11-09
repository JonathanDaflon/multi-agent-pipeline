import assert from "node:assert/strict"
import test from "node:test"
import { parseChoreRecord, setFields } from "../src/core/chore-record.mjs"
import { roleOf, TASK_MASTER } from "../src/core/roles.mjs"

const RECORD = `kind: chore
scope: qa-dashboard
created_at: "2026-10-28T10:00:00Z"
status: blocked
blocked:
  waiting_on: null
request: >-
  A blocked chore from before the rename
profile: "opencode"
model: "openai/gpt-6-luna"
`

test("the retired orchestrator name reads as the task master and nothing else changes", () => {
  assert.equal(roleOf("orchestrator"), TASK_MASTER)
  assert.equal(roleOf("task-master"), "task-master")
  assert.equal(roleOf("chore-2"), "chore-2")
  assert.equal(roleOf(null), null)
})

test("an old chore record blocked on the orchestrator parses as blocked on the task master", () => {
  const legacy = setFields(RECORD, { waiting_on: "orchestrator" })
  assert.equal(parseChoreRecord(legacy, "legacy-blocker").waiting_on, "task-master")
  const current = setFields(RECORD, { waiting_on: "task-master" })
  assert.equal(parseChoreRecord(current, "current-blocker").waiting_on, "task-master")
})
