import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import test from "node:test"
import { createApiHandler } from "../src/server/api.mjs"

test("server.mjs stays a small wiring entrypoint", async () => {
  const source = await readFile(resolve("server.mjs"), "utf8")
  assert.ok(source.trim().split(/\r?\n/).length < 120)
  assert.match(source, /startDashboardServer/)
})

function fakeResponse() {
  return {
    status: null,
    headers: null,
    body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(body) { this.body = body },
  }
}

function request({ method = "GET", path = "/api/health", host = "127.0.0.1:4318", origin } = {}) {
  return { method, url: path, headers: { host, origin } }
}

test("API routes use injected services and return JSON status responses", async () => {
  let usageCalls = 0
  const handler = createApiHandler({
    HOST: "127.0.0.1",
    API_PORT: 4318,
    DASHBOARD_PORTS: [4318, 4317],
    repoRoot: "/dashboard",
    readUsage: async () => { usageCalls += 1; return { state: "ready" } },
  })
  const health = fakeResponse()
  await handler(request(), health)
  assert.equal(health.status, 200)
  assert.deepEqual(JSON.parse(health.body), { ok: true, service: "qa-dashboard" })

  const usage = fakeResponse()
  await handler(request({ path: "/api/usage" }), usage)
  assert.equal(usage.status, 200)
  assert.deepEqual(JSON.parse(usage.body), { state: "ready" })
  assert.equal(usageCalls, 1)
})

test("API rejects a non-local Host header before calling route services", async () => {
  let routeCalls = 0
  const handler = createApiHandler({
    HOST: "127.0.0.1",
    API_PORT: 4318,
    DASHBOARD_PORTS: [4318, 4317],
    repoRoot: "/dashboard",
    readUsage: async () => { routeCalls += 1; return {} },
  })
  const response = fakeResponse()
  await handler(request({ path: "/api/usage", host: "attacker.invalid:4318" }), response)
  assert.equal(response.status, 403)
  assert.deepEqual(JSON.parse(response.body), { error: "local host required" })
  assert.equal(routeCalls, 0)
})
