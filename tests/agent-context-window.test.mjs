import test from "node:test"
import assert from "node:assert/strict"
import { contextFromUsage, CONTEXT_WINDOW, LONG_CONTEXT_WINDOW } from "../src/agent-context.mjs"

test("a context larger than the standard window is measured against the long window", () => {
  const long = contextFromUsage({ input: 2, cacheCreation: 539, cacheRead: 318_453 })
  assert.equal(long.window, LONG_CONTEXT_WINDOW)
  assert.equal(long.percent, 31.9)
  assert.equal(long.level, "green")
  const short = contextFromUsage({ input: 2, cacheCreation: 539, cacheRead: 118_453 })
  assert.equal(short.window, CONTEXT_WINDOW)
  assert.equal(short.percent, 59.5)
  assert.equal(short.level, "yellow")
  assert.equal(contextFromUsage({ input: 10, window: LONG_CONTEXT_WINDOW }).window, LONG_CONTEXT_WINDOW)
})
