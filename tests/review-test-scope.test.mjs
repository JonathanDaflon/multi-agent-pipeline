import assert from "node:assert/strict"
import test from "node:test"
import { reviewTestFiles } from "../src/review-test-scope.mjs"

test("selects the same-name test and every test that imports a changed module", () => {
  const selected = reviewTestFiles([
    "src/agent-state.mjs",
    "scripts/sync-progress.mjs",
    "tests/agent-state.test.mjs",
  ], {
    "tests/agent-state.test.mjs": 'import { agentState } from "../src/agent-state.mjs"',
    "tests/progress-board.test.mjs": 'import { agentState } from "../src/agent-state.mjs"',
    "tests/sync.test.mjs": 'await import("../scripts/sync-progress.mjs")',
    "tests/other.test.mjs": 'import { something } from "../src/other.mjs"',
  })

  assert.deepEqual(selected, [
    "tests/agent-state.test.mjs",
    "tests/progress-board.test.mjs",
    "tests/sync.test.mjs",
  ])
})

test("returns null when a changed file has no matching test", () => {
  assert.equal(reviewTestFiles(["src/untested.mjs"], {
    "tests/other.test.mjs": 'import { other } from "../src/other.mjs"',
  }), null)
  assert.equal(reviewTestFiles(["src/agent-state.mjs", "src/style.css"], {
    "tests/agent-state.test.mjs": 'import { agentState } from "../src/agent-state.mjs"',
  }), null)
})

test("a changed test file is included directly", () => {
  assert.deepEqual(reviewTestFiles(["tests/agent-state.test.mjs"], {
    "tests/agent-state.test.mjs": 'import { agentState } from "../src/agent-state.mjs"',
  }), ["tests/agent-state.test.mjs"])
})
