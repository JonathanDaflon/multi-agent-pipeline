import assert from "node:assert/strict"
import test from "node:test"
import { parseDashboardControlArgs, runDashboardControl } from "../src/qa-dashboard-control.mjs"

const config = {
  settings: {
    masterProfile: "opencode", stateDir: "/state", apiPort: 4318, webPort: 4317,
    terminalBin: "/bin/kitty", home: "/home/test",
  },
  environment: { HERDR_BIN_PATH: "/bin/herdr", QA_DASHBOARD_MASTER_PROFILE: "opencode" },
}

test("control argument parser accepts only known actions and one profile", () => {
  assert.deepEqual(parseDashboardControlArgs(["restart", "--master-profile=claude-team"], "opencode"), {
    action: "restart", masterProfile: "claude-team",
  })
  assert.throws(() => parseDashboardControlArgs(["status", "--master-profile=opencode", "--master-profile=claude-team"], "opencode"), /Usage:/)
  assert.throws(() => parseDashboardControlArgs(["bad"], "opencode"), /Usage:/)
  assert.throws(() => parseDashboardControlArgs(["herdr", "--master-profile=bad"], "opencode"), /Unknown master profile/)
})

test("status action combines dashboard and watcher state with an exit code", async () => {
  const result = await runDashboardControl(["status"], {
    config,
    controllerFactory: () => ({ status: async () => ({ pid: "42", apiPort: 4318, webPort: 4317, logPath: "/state/server.log" }) }),
    readWakeStatus: async () => ({ alive: false, pid: null, lastCycleAt: null, lastError: "stopped", startedAt: null, staleCode: false }),
  })
  assert.equal(result.exitCode, 3)
  assert.match(result.stdout, /PID: 42/)
  assert.match(result.stdout, /Wake watcher last error: stopped/)
})

test("herdr action uses injected process services and reports whether it opened a window", async () => {
  const calls = []
  const result = await runDashboardControl(["herdr"], {
    config,
    runCommand: async (command, args) => {
      calls.push([command, args])
      const error = new Error("not running")
      error.code = 1
      throw error
    },
    spawnCommand: (...args) => {
      calls.push(args)
      return { pid: 7, unref() {} }
    },
    controllerFactory: () => { throw new Error("controller should not be created for herdr") },
  })
  assert.equal(result.stdout, "Opened Herdr window\n")
  assert.deepEqual(calls[0], ["pgrep", ["-f", "kitty.* --title herdr "]])
  assert.equal(calls[1][0], "/bin/kitty")
  assert.deepEqual(calls[1][1].slice(0, 2), ["--title", "herdr "])
  assert.equal(calls[1][1].at(-1), "/bin/herdr")
})
