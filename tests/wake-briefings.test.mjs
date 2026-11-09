import assert from "node:assert/strict"
import { readFile, stat } from "node:fs/promises"
import test from "node:test"
import { briefingBullets, briefingTopicFor, WAKE_BRIEFING_TOPICS, wakePrompt } from "../src/wake-router.mjs"

const repoRoot = new URL("..", import.meta.url).pathname
const subscriptions = JSON.parse(await readFile(new URL("../config/subscriptions.json", import.meta.url), "utf8")).subscriptions

test("a briefing exists for every topic the router can emit", async () => {
  // Every subscription topic maps to a briefing: chore statuses by their status, the rest by topic.
  const emitted = new Set()
  for (const subscription of subscriptions) {
    const event = subscription.event_type === "chore_status_changed"
      ? { status: subscription.status || "in_progress", from_status: subscription.from_status }
      : {}
    const topic = briefingTopicFor({ topic: subscription.topic, event })
    if (topic) emitted.add(topic)
  }
  for (const topic of emitted) assert.ok(WAKE_BRIEFING_TOPICS.includes(topic), `router emits ${topic} with no briefing list entry`)
  for (const topic of WAKE_BRIEFING_TOPICS) {
    const path = new URL(`../config/briefings/${topic}.md`, import.meta.url)
    assert.ok((await stat(path)).isFile(), `missing briefing for ${topic}`)
    const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean)
    assert.ok(lines.length < 40, `${topic} briefing is ${lines.length} lines`)
    assert.ok(briefingBullets(topic).length === 3, `${topic} briefing needs three bullet lines at the top`)
  }
})

test("chore statuses map to the helper-next action they lead to", () => {
  const topicOf = (status, from_status) => briefingTopicFor({ topic: "chore_status_changed", event: { status, from_status } })
  assert.equal(topicOf("needs_review"), "review")
  assert.equal(topicOf("needs_review", "changes_requested"), "re_review")
  assert.equal(topicOf("changes_requested"), "rework")
  assert.equal(topicOf("reviewed"), "merge")
  assert.equal(topicOf("queued"), "start")
  assert.equal(topicOf("in_progress"), "resume")
  assert.equal(briefingTopicFor({ topic: "work_assigned", event: {} }), "start")
  assert.equal(briefingTopicFor({ topic: "queue_changed", event: {} }), "queue_changed")
  assert.equal(briefingTopicFor({ topic: "chore_status_changed", event: { status: "done" } }), null)
})

test("a wake prompt carries the topic lines, the first briefing bullets, and the briefing path", () => {
  const prompt = wakePrompt([{
    event_id: "e1", topic: "chore_status_changed", event: { status: "needs_review" },
  }], "/repo", "chore-2")
  const lines = prompt.split("\n")
  assert.equal(lines[0], "[wake] event=e1 topic=chore_status_changed")
  assert.deepEqual(lines.slice(1, 4), briefingBullets("review"))
  assert.equal(lines[4], "Read /repo/config/briefings/review.md")
  assert.equal(lines[5], "Run node /repo/scripts/helper-next.mjs chore-2 and follow its action.")
})
