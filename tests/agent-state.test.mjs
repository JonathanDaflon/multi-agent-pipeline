import assert from "node:assert/strict"
import test from "node:test"
import { agentState, agentStateClass, agentStateLabel, withAgentState } from "../src/agent-state.mjs"

test("maps Herdr runtime states to dashboard agent states", () => {
  assert.deepEqual([
    "working", "idle", "done", "blocked", "starting", "", undefined,
  ].map(agentState), [
    "active", "idle", "idle", "waiting-for-you", "unknown", "unknown", "unknown",
  ])
})

test("provides readable labels and separate agent-state CSS classes", () => {
  assert.deepEqual(["active", "idle", "waiting-for-you", "unknown"].map(agentStateLabel), [
    "ACTIVE", "IDLE", "WAITING FOR YOU", "UNKNOWN",
  ])
  assert.equal(agentStateClass("waiting-for-you"), "agent-state-waiting-for-you")
  assert.equal(agentStateClass("done"), "agent-state-unknown")
})

test("normalizes an agent while retaining the raw Herdr value for scripts and tooltips", () => {
  assert.deepEqual(withAgentState({ name: "worker", agent_status: "done", status: "done", pane_id: "p1" }), {
    name: "worker", pane_id: "p1", agent_state: "idle", herdr_status: "done",
  })
})
