import assert from "node:assert/strict"
import test from "node:test"
import {
  agentRole,
  compareAgents,
  displayName,
  loadAgentRoles,
  parseAgentName,
  poolOf,
  validateAgentRoles,
  withNamingFields,
} from "../src/agent-names.mjs"

const roles = validateAgentRoles({
  names: [
    { name: "opencode-master", role: "work manager" },
    { name: "fable", role: "task master" },
    { name: "chore-1", role: "reviewer" },
  ],
  patterns: [
    { pattern: "chore-team-*", role: "implementer" },
    { pattern: "task-*", role: "task" },
  ],
})

test("parses helper and master names into pool, variant, number and legacy", () => {
  assert.deepEqual(parseAgentName("chore-1"), { pool: "chore", variant: "opencode", number: 1, legacy: false })
  assert.deepEqual(parseAgentName("chore-team-3"), { pool: "chore", variant: "team", number: 3, legacy: false })
  assert.deepEqual(parseAgentName("ask-2"), { pool: "ask", variant: null, number: 2, legacy: false })
  assert.deepEqual(parseAgentName("task-10"), { pool: "task", variant: null, number: 10, legacy: false })
  assert.deepEqual(parseAgentName("work-manager"), { pool: "master", variant: "opencode", number: null, legacy: false })
  assert.deepEqual(parseAgentName("task-master"), { pool: "master", variant: null, number: null, legacy: false })
  assert.deepEqual(parseAgentName("opencode-master"), { pool: "master", variant: "opencode", number: null, legacy: true })
  assert.deepEqual(parseAgentName("claude-master"), { pool: "master", variant: null, number: null, legacy: false })
  assert.deepEqual(parseAgentName("fable"), { pool: "master", variant: null, number: null, legacy: true })
  assert.deepEqual(parseAgentName("chore-reviewer"), { pool: "chore", variant: null, number: null, legacy: true })
})

test("rejects garbage input as legacy other, without throwing", () => {
  for (const input of ["", "Chore-1", "gpt-luna-6", null, undefined, 42]) {
    assert.deepEqual(parseAgentName(input), { pool: "other", variant: null, number: null, legacy: true }, String(input))
  }
  assert.equal(poolOf("gpt-luna-6"), "other")
})

test("treats zero, leading zeros and empty numbers as legacy names in their pool", () => {
  for (const input of ["chore-0", "chore-01", "chore-team-", "ask-"]) {
    assert.equal(parseAgentName(input).legacy, true, input)
    assert.equal(parseAgentName(input).number, null, input)
  }
  assert.equal(poolOf("chore-team-"), "chore")
})

test("sorts masters first, then chore, ask, task, other", () => {
  const names = ["gpt-luna-6", "task-1", "ask-1", "chore-1", "claude-master", "opencode-master"]
  assert.deepEqual([...names].sort(compareAgents), ["claude-master", "opencode-master", "chore-1", "ask-1", "task-1", "gpt-luna-6"])
})

test("sorts opencode before team, and numerically within a variant", () => {
  const names = ["chore-team-1", "chore-10", "chore-2", "chore-team-2", "chore-1"]
  assert.deepEqual([...names].sort(compareAgents), ["chore-1", "chore-2", "chore-10", "chore-team-1", "chore-team-2"])
  assert.equal(compareAgents("chore-2", "chore-10") < 0, true)
  assert.equal(compareAgents("chore-team-1", "chore-10") > 0, true)
})

test("sorts legacy names last within their pool", () => {
  const names = ["chore-reviewer", "chore-10", "chore-2"]
  assert.deepEqual([...names].sort(compareAgents), ["chore-2", "chore-10", "chore-reviewer"])
  assert.deepEqual(["fable", "claude-master", "opencode-master"].sort(compareAgents), ["claude-master", "opencode-master", "fable"])
})

test("displayName spaces numbered helpers and leaves other names unchanged", () => {
  assert.equal(displayName("chore-1"), "chore 1")
  assert.equal(displayName("chore-team-3"), "chore team 3")
  assert.equal(displayName("ask-2"), "ask 2")
  assert.equal(displayName("task-10"), "task 10")
  assert.equal(displayName("chore-reviewer"), "chore-reviewer")
  assert.equal(displayName("opencode-master"), "opencode-master")
  assert.equal(displayName("gpt-luna-6"), "gpt-luna-6")
})

test("agentRole returns the exact match first, then the first pattern, then null", () => {
  assert.equal(agentRole("opencode-master", roles), "work manager")
  assert.equal(agentRole("chore-1", roles), "reviewer")
  assert.equal(agentRole("chore-team-3", roles), "implementer")
  assert.equal(agentRole("task-10", roles), "task")
  assert.equal(agentRole("ask-2", roles), null)
  assert.equal(agentRole("chore-2", roles), null)
})

test("a pattern must match the whole name", () => {
  const config = validateAgentRoles({ names: [], patterns: [{ pattern: "chore-team-*", role: "implementer" }] })
  assert.equal(agentRole("chore-team-", config), "implementer")
  assert.equal(agentRole("chore-team", config), null)
  assert.equal(agentRole("xchore-team-1", config), null)
  assert.equal(agentRole("chore-team-1-extra", config), "implementer")
})

test("validation rejects unknown roles, duplicate keys, bad names and unknown fields", () => {
  assert.throws(() => validateAgentRoles({ names: [{ name: "chore-1", role: "boss" }], patterns: [] }), /unknown role "boss"/)
  assert.throws(() => validateAgentRoles({
    names: [{ name: "chore-1", role: "reviewer" }, { name: "chore-1", role: "implementer" }],
    patterns: [],
  }), /duplicate name chore-1/)
  assert.throws(() => validateAgentRoles({
    names: [],
    patterns: [{ pattern: "task-*", role: "task" }, { pattern: "task-*", role: "ask" }],
  }), /duplicate pattern task-\*/)
  assert.throws(() => validateAgentRoles({ names: [{ name: "Bad Name", role: "task" }], patterns: [] }), /not a valid agent name/)
  assert.throws(() => validateAgentRoles({ names: [], patterns: [{ pattern: "task", role: "task" }] }), /must be lowercase/)
  assert.throws(() => validateAgentRoles({ names: [], patterns: [], extra: true }), /unknown key extra/)
  assert.throws(() => validateAgentRoles({ names: {}, patterns: [] }), /must be arrays/)
})

test("loads the tracked roles file and reports a missing file", async () => {
  const config = await loadAgentRoles()
  assert.equal(agentRole("opencode-master", config), "work manager")
  assert.equal(agentRole("chore-team-9", config), "implementer")
  await assert.rejects(loadAgentRoles(new URL("../config/missing.json", import.meta.url)), /Could not load agent roles/)
})

test("withNamingFields keeps every existing field and adds pool, number, display and role", () => {
  const entry = { paneId: "w1-p2", name: "chore-team-3", agent: "claude", agent_state: "idle", herdr_status: "idle", profile: "claude-team" }
  const result = withNamingFields(entry, roles)
  assert.deepEqual(result, {
    ...entry,
    pool: "chore",
    number: 3,
    display: "chore team 3",
    role: "implementer",
  })
  assert.deepEqual(Object.keys(entry).every((key) => key in result), true)
})
