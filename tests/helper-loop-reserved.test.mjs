import test from "node:test"
import assert from "node:assert/strict"
import { nextHelperAction } from "../src/helper-loop.mjs"

const chore = (slug, extra = {}) => ({ slug, status: "queued", created_at: `2026-10-28T00:00:0${slug.length % 10}Z`, depends_on: [], ...extra })
const assigned = (slug, agent) => ({ event_type: "work_assigned", item_type: "chore", work_type: "chore", item_id: slug, work_id: slug, assigned_agent: agent })
const team = (name) => ({ event_type: "agent_profile_recorded", item_type: "agent", item_id: name, agent_name: name, profile: "claude-team" })

test("a queued chore assigned to another seat is reserved for it", () => {
  const chores = [chore("reserved"), chore("free")]
  const events = [assigned("reserved", "chore-3")]
  assert.deepEqual([nextHelperAction({ agentName: "chore-1", chores, events, repoRoot: "/r" }).slug], ["free"])
  assert.deepEqual([nextHelperAction({ agentName: "chore-3", chores, events, repoRoot: "/r" }).slug], ["reserved"])
})

test("a profile_required record no longer gates the offer: a Team seat takes it too", () => {
  const chores = [chore("sensitive", { profile_required: true, created_at: "2026-10-28T00:00:00Z" }), chore("plain", { created_at: "2026-10-28T00:00:09Z" })]
  assert.equal(nextHelperAction({ agentName: "chore-1", chores, events: [team("chore-1")], repoRoot: "/r" }).slug, "sensitive")
  assert.equal(nextHelperAction({ agentName: "chore-3", chores, events: [], repoRoot: "/r" }).slug, "sensitive")
})
