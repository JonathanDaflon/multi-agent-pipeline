import assert from "node:assert/strict"
import test from "node:test"
import { localHostHeader } from "../src/local-host.mjs"

const ports = [4318, 4317]

test("accepts local hostnames on the dashboard ports", () => {
  assert.equal(localHostHeader("127.0.0.1:4318", ports), true)
  assert.equal(localHostHeader("localhost:4317", ports), true)
  assert.equal(localHostHeader("LOCALHOST:4318", ports), true)
})

test("rejects foreign hosts, such as a DNS rebinding name", () => {
  assert.equal(localHostHeader("evil.example:4318", ports), false)
  assert.equal(localHostHeader("127.0.0.1.evil.example:4318", ports), false)
  assert.equal(localHostHeader("localhost.evil.example:4318", ports), false)
})

test("rejects local hosts on other ports and hosts without a port", () => {
  assert.equal(localHostHeader("127.0.0.1:9999", ports), false)
  assert.equal(localHostHeader("127.0.0.1", ports), false)
  assert.equal(localHostHeader("localhost", ports), false)
  assert.equal(localHostHeader("[::1]:4318", ports), false)
})

test("rejects a missing Host header", () => {
  assert.equal(localHostHeader(undefined, ports), false)
  assert.equal(localHostHeader("", ports), false)
})
