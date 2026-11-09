import assert from "node:assert/strict"
import test from "node:test"
import { createPaneCloseCoordinator } from "../src/pane-close-coordinator.mjs"

test("coalesces overlapping closes and treats a completed close as idempotent", async () => {
  const closePaneOnce = createPaneCloseCoordinator()
  let releaseClose
  let calls = 0
  const closePane = () => {
    calls += 1
    return new Promise((resolve) => { releaseClose = resolve })
  }

  const first = closePaneOnce("w1:p6", closePane)
  const second = closePaneOnce("w1:p6", closePane)
  await Promise.resolve()
  assert.equal(calls, 1)

  releaseClose({ status: 200, body: { closedPaneId: "w1:p6" } })
  assert.deepEqual(await first, { status: 200, body: { closedPaneId: "w1:p6" } })
  assert.deepEqual(await second, { status: 200, body: { closedPaneId: "w1:p6" } })

  const retry = await closePaneOnce("w1:p6", () => {
    calls += 1
    throw new Error("a completed close must not be sent again")
  })
  assert.deepEqual(retry, { status: 200, body: { closedPaneId: "w1:p6" } })
  assert.equal(calls, 1)
})

test("allows a failed pane close to be retried", async () => {
  const closePaneOnce = createPaneCloseCoordinator()
  const failed = await closePaneOnce("w1:p6", async () => ({ status: 502, body: { error: "still active" } }))
  const retried = await closePaneOnce("w1:p6", async () => ({ status: 200, body: { closedPaneId: "w1:p6" } }))

  assert.equal(failed.status, 502)
  assert.equal(retried.status, 200)
})
