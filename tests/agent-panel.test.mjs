import assert from "node:assert/strict"
import test from "node:test"
import { groupHelpersByState } from "../src/agent-panel.mjs"

test("groups helpers by dashboard state, counts them, and puts active helpers first", () => {
  const groups = groupHelpersByState([
    { name: "done-agent", status: "done" },
    { name: "idle-b", status: "idle" },
    { name: "worker-b", status: "working" },
    { name: "worker-a", status: "working" },
    { name: "idle-a", status: "idle" },
    { name: "blocked-agent", status: "blocked" },
    { name: "odd-status", status: "starting" },
  ])
  assert.deepEqual(groups.map(({ status, count, agents }) => ({ status, count, names: agents.map((agent) => agent.name) })), [
    { status: "active", count: 2, names: ["worker-a", "worker-b"] },
    { status: "idle", count: 3, names: ["done-agent", "idle-a", "idle-b"] },
    { status: "waiting-for-you", count: 1, names: ["blocked-agent"] },
    { status: "unknown", count: 1, names: ["odd-status"] },
  ])
})
