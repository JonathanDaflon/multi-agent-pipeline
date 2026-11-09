import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { recordAgentProfile } from "../src/agent-profile-record.mjs"

test("records an explicit profile without contacting Herdr and does not duplicate it", async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), "qa-agent-profile-"))
  const eventPath = join(repoRoot, "chores", "events.jsonl")
  try {
    const values = { repoRoot, eventPath, agentName: "pane:w2:p4", paneId: "w2:p4", profile: "claude-team" }
    assert.equal((await recordAgentProfile(values)).recorded, true)
    assert.equal((await recordAgentProfile(values)).recorded, false)
    const events = (await readFile(eventPath, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(events.length, 1)
    assert.equal(events[0].event_type, "agent_profile_recorded")
    assert.equal(events[0].pane_id, "w2:p4")
  } finally {
    await rm(repoRoot, { recursive: true, force: true })
  }
})

test("requires an explicit supported profile", async () => {
  await assert.rejects(recordAgentProfile({
    repoRoot: "/synthetic/repo",
    agentName: "pane:w2:p4",
    paneId: "w2:p4",
    profile: "claude",
  }), /explicit profile/)
})
