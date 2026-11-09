import assert from "node:assert/strict"
import test from "node:test"
import { notifyChoreStatusChange } from "../src/chore-notifications.mjs"

test("notifies with only the chore slug and new review or blocked status", async () => {
  const notifications = []
  const notify = async (...details) => notifications.push(details)

  assert.equal(await notifyChoreStatusChange({
    slug: "synthetic-chore",
    fromStatus: "in_progress",
    status: "review",
    notify,
  }), true)
  assert.equal(await notifyChoreStatusChange({
    slug: "blocked-chore",
    fromStatus: "assigned",
    status: "blocked",
    notify,
  }), true)
  assert.deepEqual(notifications, [["synthetic-chore", "review"], ["blocked-chore", "blocked"]])
})

test("skips notifications when status did not change or is not review or blocked", async () => {
  const notifications = []
  const notify = async (...details) => notifications.push(details)

  assert.equal(await notifyChoreStatusChange({ slug: "same-status", fromStatus: "review", status: "review", notify }), false)
  assert.equal(await notifyChoreStatusChange({ slug: "other-status", fromStatus: "assigned", status: "in_progress", notify }), false)
  assert.deepEqual(notifications, [])
})

test("respects the notification opt-out", async () => {
  let called = false
  const notify = async () => { called = true }

  assert.equal(await notifyChoreStatusChange({
    slug: "opted-out",
    fromStatus: "in_progress",
    status: "review",
    notify,
    disabled: "1",
  }), false)
  assert.equal(called, false)
})
