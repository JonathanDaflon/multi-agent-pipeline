import assert from "node:assert/strict"
import test from "node:test"
import { AGENT_LIST_CACHE_MS, createAgentListCache } from "../src/agent-list-cache.mjs"

test("agent list cache uses a five-second TTL and supports explicit refresh", async () => {
  let clock = 10_000
  let calls = 0
  const cache = createAgentListCache({
    ttlMs: AGENT_LIST_CACHE_MS,
    now: () => clock,
    load: async () => [{ name: `agent-${++calls}` }],
  })

  assert.deepEqual(await cache.get(), [{ name: "agent-1" }])
  clock += AGENT_LIST_CACHE_MS - 1
  assert.deepEqual(await cache.get(), [{ name: "agent-1" }])
  assert.deepEqual(await cache.get(true), [{ name: "agent-2" }])
  assert.equal(calls, 2)
  clock += AGENT_LIST_CACHE_MS
  assert.deepEqual(await cache.get(), [{ name: "agent-3" }])
  assert.equal(calls, 3)
  cache.invalidate()
  assert.deepEqual(await cache.get(), [{ name: "agent-4" }])
})

test("concurrent agent list requests share a load and failures are not cached", async () => {
  let calls = 0
  const cache = createAgentListCache({
    load: async () => {
      calls += 1
      if (calls === 1) throw new Error("Herdr unavailable")
      return [{ name: "helper" }]
    },
  })
  await assert.rejects(cache.get(), /Herdr unavailable/)
  const [left, right] = await Promise.all([cache.get(), cache.get()])
  assert.deepEqual(left, [{ name: "helper" }])
  assert.deepEqual(right, [{ name: "helper" }])
  assert.equal(calls, 2)
})
