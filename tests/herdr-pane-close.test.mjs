import assert from "node:assert/strict"
import test from "node:test"
import { closeHerdrPane } from "../src/herdr-pane-close.mjs"

test("revalidates and retries once when Herdr says the live pane was not found", async () => {
  const calls = []
  const responses = [
    { error: new Error("not found"), stderr: "pane not found" },
    { stdout: '{"result":{"pane":{"pane_id":"w1:p6"}}}' },
    { stdout: '{"result":{"type":"ok"}}' },
  ]
  const run = async (args) => {
    calls.push(args)
    return responses.shift()
  }

  assert.deepEqual(await closeHerdrPane("w1:p6", run), { closed: true })
  assert.deepEqual(calls, [
    ["pane", "close", "w1:p6"],
    ["pane", "get", "w1:p6"],
    ["pane", "close", "w1:p6"],
  ])
})

test("does not retry a close error when pane get says the pane is stale", async () => {
  const calls = []
  const responses = [
    { error: new Error("not found"), stderr: "pane not found" },
    { error: new Error("not found"), stderr: "pane not found" },
  ]
  const run = async (args) => {
    calls.push(args)
    return responses.shift()
  }

  const result = await closeHerdrPane("w1:p6", run)
  assert.equal(result.closed, false)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1], ["pane", "get", "w1:p6"])
})

test("recognizes Herdr's structured pane_not_found code", async () => {
  const calls = []
  const responses = [
    { error: new Error("Herdr error"), stderr: '{"code":"pane_not_found"}' },
    { stdout: '{"result":{"pane":{"pane_id":"w1:p6"}}}' },
    { stdout: '{"result":{"type":"ok"}}' },
  ]
  const run = async (args) => {
    calls.push(args)
    return responses.shift()
  }

  assert.deepEqual(await closeHerdrPane("w1:p6", run), { closed: true })
  assert.equal(calls.length, 3)
})

test("does not retry other Herdr close errors", async () => {
  const calls = []
  const run = async (args) => {
    calls.push(args)
    return { error: new Error("close denied"), stderr: "close denied" }
  }

  const result = await closeHerdrPane("w1:p6", run)
  assert.equal(result.closed, false)
  assert.deepEqual(calls, [["pane", "close", "w1:p6"]])
})
