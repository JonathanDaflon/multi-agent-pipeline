import assert from "node:assert/strict"
import { lstat, mkdtemp, readlink, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  agentProfile,
  assertClaudeTeamLaunchSafe,
  ensureMasterAgent,
  isProductionName,
  launchCommand,
  loadMasterProfiles,
  masterLaunchEnvironment,
  profileEnvironment,
  recordedAgentProfile,
  summarizeForClaudeTeam,
} from "../src/master-profile.mjs"

const fakeHome = "/synthetic/home"

test("loads configured profiles and resolves launch environments without Claude config copying", async () => {
  const { profiles, defaultProfile } = await loadMasterProfiles()
  assert.equal(defaultProfile, "opencode")
  assert.equal(profiles["claude-team"].launchCommand, "~/.local/bin/claude-team")
  assert.equal(profiles["claude-enterprise"].launchCommand, "~/.local/bin/claude-enterprise")
  assert.equal(launchCommand(profiles["claude-team"], fakeHome), `${fakeHome}/.local/bin/claude-team`)
  assert.equal(launchCommand(profiles["claude-enterprise"], fakeHome), `${fakeHome}/.local/bin/claude-enterprise`)
  assert.deepEqual(profileEnvironment("opencode", profiles.opencode, {
    home: fakeHome,
    handoffModel: "openai/gpt-6-luna",
  }), {
    OPENCODE_CONFIG_CONTENT: '{"model":"openai/gpt-6-luna"}',
    QA_DASHBOARD_MASTER_PROFILE: "opencode",
    QA_DASHBOARD_MASTER_AGENT_NAME: "work-manager",
  })
  assert.deepEqual(profileEnvironment("claude-team", profiles["claude-team"], { home: fakeHome }), {
    QA_DASHBOARD_MASTER_PROFILE: "claude-team",
    QA_DASHBOARD_MASTER_AGENT_NAME: "claude-master",
  })
  assert.equal(profileEnvironment("claude-enterprise", profiles["claude-enterprise"], { home: fakeHome })
    .CLAUDE_CONFIG_DIR, undefined)
})

test("maps Herdr kind and explicit profile metadata without inferring Claude config directories", () => {
  assert.equal(agentProfile({ agent: "opencode" }), "opencode")
  assert.equal(agentProfile({ agent: "claude", env: { QA_DASHBOARD_MASTER_PROFILE: "claude-team" } }), "claude-team")
  assert.equal(agentProfile({ agent: "claude", env: { CLAUDE_CONFIG_DIR: `${fakeHome}/.claude-team` } }), null)
  assert.equal(agentProfile({ agent: "claude", profile: "claude-enterprise" }), "claude-enterprise")
})

test("blocks Team launch in production and reports both configured contexts", () => {
  assert.equal(isProductionName("example-prod"), true)
  assert.equal(isProductionName("non-prod"), false)
  assert.equal(isProductionName("production-west"), true)

  const messages = []
  assert.throws(() => assertClaudeTeamLaunchSafe({
    awsProfile: "example-prod",
    kubectlContext: "dev-cluster",
    log: (message) => messages.push(message),
  }), /production AWS profile/)
  assert.match(messages[0], /AWS_PROFILE=example-prod; kubectl current-context=dev-cluster/)
})

test("requires a verified Kubernetes context for Claude Team", () => {
  assert.throws(() => assertClaudeTeamLaunchSafe({ awsProfile: "non-prod", kubectlContext: "" , log: () => {} }), /could not be verified/)
})

test("Claude launch shims use Herdr's canonical kind and keep Team cloud config empty", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "qa-master-launch-"))
  try {
    const profile = (await loadMasterProfiles(new URL("../config/profiles.json", import.meta.url))).profiles["claude-team"]
    const environment = await masterLaunchEnvironment("claude-team", profile, {
      home: fakeHome,
      stateDir,
      commandEnv: { PATH: "/synthetic/bin" },
    })
    const shimDir = join(stateDir, "agent-launchers", "claude-team")
    const shim = join(shimDir, "claude")
    assert.equal(environment.PATH, `${shimDir}${process.platform === "win32" ? ";" : ":"}/synthetic/bin`)
    assert.equal((await lstat(shim)).isSymbolicLink(), true)
    assert.equal(await readlink(shim), `${fakeHome}/.local/bin/claude-team`)
    assert.equal(environment.AWS_PROFILE, "")
    assert.equal(environment.AWS_ACCESS_KEY_ID, "")
    assert.equal(environment.KUBECONFIG, `${fakeHome}/.claude-team/no-cloud/kubeconfig`)
    assert.equal(environment.AWS_CONFIG_FILE, `${fakeHome}/.claude-team/no-cloud/aws-config`)
    assert.equal(Object.hasOwn(environment, "ANTHROPIC_API_KEY"), false)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test("reuses a named Enterprise master without creating a new Herdr agent", async () => {
  const calls = []
  const result = await ensureMasterAgent({
    profileName: "claude-enterprise",
    profile: { masterAgentName: "claude-master", kind: "claude", launchCommand: "~/.local/bin/claude-enterprise" },
    repoRoot: "/synthetic/repo",
    run: async (args) => {
      calls.push(args)
      return { stdout: JSON.stringify({ result: { agents: [{ name: "claude-master", pane_id: "w3:p8" }] } }) }
    },
  })
  assert.deepEqual(result, { paneId: "w3:p8", reused: true, status: "unknown" })
  assert.deepEqual(calls, [["agent", "list"]])
})

test("reuses a live master that still runs under its legacy name", async () => {
  const calls = []
  const result = await ensureMasterAgent({
    profileName: "opencode",
    profile: { masterAgentName: "work-manager", kind: "opencode", launchCommand: "opencode" },
    legacyNames: ["opencode-master"],
    repoRoot: "/synthetic/repo",
    run: async (args) => {
      calls.push(args)
      return { stdout: JSON.stringify({ result: { agents: [{ name: "opencode-master", pane_id: "w3:p6", agent_status: "idle" }] } }) }
    },
  })
  assert.deepEqual(result, { paneId: "w3:p6", reused: true, status: "idle" })
  assert.deepEqual(calls, [["agent", "list"]])
})

test("reuses the existing Claude Team master when that profile is selected", async () => {
  let beforeLaunchCalled = false
  const result = await ensureMasterAgent({
    profileName: "claude-team",
    profile: { masterAgentName: "claude-master", kind: "claude", launchCommand: "~/.local/bin/claude-team" },
    repoRoot: "/synthetic/repo",
    run: async () => ({ stdout: '{"result":{"agents":[{"name":"claude-master","pane_id":"w3:p8","agent_status":"idle"}]}}' }),
    beforeLaunch: async () => { beforeLaunchCalled = true },
  })
  assert.deepEqual(result, { paneId: "w3:p8", reused: true, status: "idle" })
  assert.equal(beforeLaunchCalled, false)
})

test("uses a fake Herdr runner and isolated Team environment for a new master", async () => {
  const calls = []
  let checkedSafety = false
  const fakeEnvironment = {
    ANTHROPIC_API_KEY: "fake-key", PATH: "/synthetic/bin", HERDR_ENV: "1", HERDR_PANE_ID: "w1:p0",
  }
  const stateDir = await mkdtemp(join(tmpdir(), "qa-master-profile-"))
  try {
    const result = await ensureMasterAgent({
      profileName: "claude-team",
      profile: {
        label: "Claude Team",
        masterAgentName: "claude-master",
        kind: "claude",
        launchCommand: "~/.local/bin/claude-team",
        configDir: "~/.claude-team",
        environment: {
          QA_DASHBOARD_MASTER_PROFILE: "${MASTER_PROFILE}",
          QA_DASHBOARD_MASTER_AGENT_NAME: "${MASTER_AGENT_NAME}",
        },
      },
      home: fakeHome,
      handoffModel: "fake-model",
      repoRoot: "/synthetic/repo",
      stateDir,
      commandArgs: ["--model", "claude-haiku-5-5"],
      commandEnv: fakeEnvironment,
      beforeLaunch: async () => { checkedSafety = true },
      run: async (args, env) => {
        calls.push({ args, env })
        if (args[0] === "agent" && args[1] === "list") return { stdout: '{"result":{"agents":[]}}' }
        if (args[0] === "pane" && args[1] === "split") return { stdout: '{"result":{"pane":{"pane_id":"w1:p1"}}}' }
        if (args[0] === "agent" && args[1] === "start") return { stdout: "{}" }
        throw new Error(`Unexpected fake Herdr call: ${args[0]}`)
      },
    })

    assert.deepEqual(result, { paneId: "w1:p1", reused: false })
    assert.equal(checkedSafety, true)
    assert.deepEqual(calls[1].args.slice(0, 8), ["pane", "split", "w1:p0", "--direction", "right", "--cwd", "/synthetic/repo", "--no-focus"])
    assert.ok(calls[1].args.includes("AWS_PROFILE="))
    assert.ok(calls[1].args.some((value) => value === "KUBECONFIG=/synthetic/home/.claude-team/no-cloud/kubeconfig"))
    assert.deepEqual(calls.at(-1).args, [
      "agent", "start", "claude-master", "--kind", "claude", "--pane", "w1:p1", "--timeout", "90000",
      "--", "--model", "claude-haiku-5-5",
    ])
    assert.ok(calls[1].args.includes("QA_DASHBOARD_MASTER_PROFILE=claude-team"))
    assert.equal(calls[0].env.ANTHROPIC_API_KEY, undefined)
    assert.deepEqual(fakeEnvironment, {
      ANTHROPIC_API_KEY: "fake-key", PATH: "/synthetic/bin", HERDR_ENV: "1", HERDR_PANE_ID: "w1:p0",
    })
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test("Claude Team dashboard summaries contain counts and statuses, not task or environment content", () => {
  const summary = summarizeForClaudeTeam({
    capturedAt: "2026-10-27T00:00:00Z",
    masterAgentName: "claude-master",
    views: {
      workday: { ok: true, data: { pull_requests: [{ title: "PRIVATE TASK NAME", status: "In Progress" }] } },
      progress: { ok: true, data: { items: [{ title: "PRIVATE_KUBECONFIG_CONTEXT", status: "ready" }] } },
      helpers: { ok: true, data: [{ recentOutput: "SECRET=.env-value", status: "working" }] },
    },
  })
  const serialized = JSON.stringify(summary)
  assert.equal(summary.masterProfile, "claude-team")
  assert.match(serialized, /In Progress/)
  assert.match(serialized, /working/)
  assert.doesNotMatch(serialized, /PRIVATE TASK NAME|PRIVATE_KUBECONFIG_CONTEXT|SECRET=|claude-master/)
})

test("uses explicit agent profile events instead of inferring from config directories", () => {
  assert.equal(recordedAgentProfile({ name: "worker", pane_id: "p1", env: { CLAUDE_CONFIG_DIR: "~/.claude-team" } }, [
    { event_type: "helper_started", agent_name: "worker", pane_id: "p1", profile: "claude-team" },
  ]), "claude-team")
  assert.equal(recordedAgentProfile({ name: "worker", pane_id: "p2", env: { CLAUDE_CONFIG_DIR: "~/.claude" } }, [
    { event_type: "helper_started", agent_name: "worker", pane_id: "p1", profile: "claude-enterprise" },
  ]), null)
  assert.equal(recordedAgentProfile({ name: "pane:w2:p4", pane_id: "w2:p4" }, [
    { event_type: "agent_profile_recorded", agent_name: "pane:w2:p4", pane_id: "w2:p4", profile: "claude-team" },
  ]), "claude-team")
})
