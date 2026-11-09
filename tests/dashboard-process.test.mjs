import assert from "node:assert/strict"
import test from "node:test"
import { createDashboardController, findDashboardPid } from "../src/dashboard-process.mjs"

const root = "/work/qa-dashboard"

test("identifies only the Node dashboard server listening on both dashboard ports", () => {
  assert.equal(findDashboardPid({
    apiPids: ["101", "202"],
    webPids: ["101", "303"],
    processes: new Map([
      ["101", { cwd: root, command: "/usr/local/bin/node server.mjs" }],
      ["202", { cwd: root, command: "node server.mjs" }],
    ]),
    root,
  }), "101")
  assert.equal(findDashboardPid({
    apiPids: ["202"],
    webPids: ["202"],
    processes: { "202": { cwd: "/other", command: "node server.mjs" } },
    root,
  }), null)
})

test("restart signals the verified dashboard process, waits for ports, then launches detached server", async () => {
  const calls = []
  let waitCount = 0
  let listeners = { 4318: ["101"], 4317: ["101"] }
  const processInfo = { cwd: root, command: "node server.mjs" }
  const controller = createDashboardController({
    root,
    apiPort: 4318,
    webPort: 4317,
    logPath: "/logs/server.log",
    listPids: async (port) => listeners[port],
    getProcessInfo: async () => processInfo,
    signalProcess: async (pid, signal) => {
      calls.push(["signal", pid, signal])
    },
    launchServer: async (options) => {
      calls.push(["launch", options])
      return { pid: 404 }
    },
    sleep: async () => {
      waitCount += 1
      listeners = { 4318: [], 4317: [] }
    },
  })

  assert.deepEqual(await controller.restart(), {
    pid: "404", apiPort: 4318, webPort: 4317, logPath: "/logs/server.log",
  })
  assert.deepEqual(calls, [
    ["signal", "101", "SIGTERM"],
    ["launch", { root, logPath: "/logs/server.log" }],
  ])
  assert.equal(waitCount, 1)
})

test("status reports a verified dashboard PID, ports, and log path", async () => {
  const controller = createDashboardController({
    root,
    apiPort: 4318,
    webPort: 4317,
    logPath: "/logs/server.log",
    listPids: async () => ["101"],
    getProcessInfo: async () => ({ cwd: root, command: "node server.mjs" }),
    signalProcess: async () => {},
    launchServer: async () => ({ pid: 1 }),
  })

  assert.deepEqual(await controller.status(), {
    pid: "101", apiPort: 4318, webPort: 4317, logPath: "/logs/server.log",
  })
})

test("refuses to stop an unverified listener", async () => {
  let signaled = false
  let launched = false
  const controller = createDashboardController({
    root,
    apiPort: 4318,
    webPort: 4317,
    logPath: "/logs/server.log",
    listPids: async (port) => port === 4318 ? ["202"] : [],
    getProcessInfo: async () => ({ cwd: "/other", command: "node server.mjs" }),
    signalProcess: async () => { signaled = true },
    launchServer: async () => { launched = true; return { pid: 303 } },
  })

  await assert.rejects(controller.restart(), /unverified process/)
  assert.equal(signaled, false)
  assert.equal(launched, false)
})
