import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { claimSeat } from "../src/core/seats.mjs"
import { readProgressEvents } from "../src/progress-board.mjs"
import { launchClaudeSeat } from "../src/claude-seat-launch.mjs"
import {
  callerClaudeEnvironment, claudeAncestorPid, confirmSeatProfile, hasCurrentConfirmation, processEnvironment,
  requireSeatProfile, verifyClaudeEnvironment,
} from "../src/seat-profile.mjs"

const HOME = "/synthetic/home"
const PROFILES = { profiles: { "claude-team": { kind: "claude", configDir: "~/.claude-team" } } }
const TEAM_ENV = { CLAUDE_CONFIG_DIR: `${HOME}/.claude-team` }
const WRONG_ENV = { CLAUDE_CONFIG_DIR: `${HOME}/.claude` }

// The live environment of the Claude process: what the pane's Claude runs with.
const live = (environment) => ({ readProcessEnvironment: async () => environment })

async function withRepo(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-seat-profile-"))
  try {
    return await run(root, join(root, "chores", "events.jsonl"))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function occupy(root, { seat = "chore-1", paneId = "w1:p1", profile = "claude-team" } = {}) {
  return claimSeat({
    repoRoot: root, seat, paneId, profile, model: "test-model",
    listAgents: async () => [{ name: seat, pane_id: paneId }],
  })
}

const confirmations = (events) => events.filter((event) => event.event_type === "seat_profile_confirmed")
const needsHuman = (events) => events.filter((event) => event.event_type === "needs_human")

test("a Claude seat verifies only its profile's config dir", () => {
  const configDir = "~/.claude-team"
  assert.equal(verifyClaudeEnvironment({ profileName: "claude-team", configDir, home: HOME, environment: TEAM_ENV }), configDir)
  assert.throws(() => verifyClaudeEnvironment({ profileName: "claude-team", configDir, home: HOME, environment: {} }), /unset/)
  assert.throws(() => verifyClaudeEnvironment({ profileName: "claude-team", configDir, home: HOME, environment: WRONG_ENV }), /does not match/)
  assert.throws(() => verifyClaudeEnvironment({ profileName: "claude-team", configDir, home: HOME, environment: undefined }), /could not be read/)
  assert.throws(() => verifyClaudeEnvironment({
    profileName: "claude-enterprise", configDir: undefined, home: HOME, environment: WRONG_ENV,
  }), /accept only claude-team/)
})

test("the Claude process is found in the parent chain, and absent when none runs", async () => {
  const table = {
    100: { ppid: 90, args: "node scripts/helper-next.mjs chore-1" },
    90: { ppid: 80, args: "/bin/zsh -c helper" },
    80: { ppid: 1, args: "/Users/x/.local/share/claude/versions/2.1.0 --verbose" },
  }
  assert.equal(await claudeAncestorPid(100, { ps: async (pid) => table[pid] || null }), 80)
  assert.equal(await claudeAncestorPid(100, { ps: async () => ({ ppid: 1, args: "/bin/zsh" }) }), null)
})

test("the live environment is read from the Claude process, and missing or unreadable is distinct", async () => {
  const text = "claude --model x PATH=/bin CLAUDE_CONFIG_DIR=/synthetic/home/.claude-team AWS_PROFILE="
  assert.deepEqual(await processEnvironment(4242, { ps: async () => text }), { CLAUDE_CONFIG_DIR: "/synthetic/home/.claude-team" })
  assert.deepEqual(await processEnvironment(4242, { ps: async () => "claude --model x PATH=/bin" }), {})
  assert.equal(await processEnvironment(4242, { ps: async () => null }), null)
  const caller = await callerClaudeEnvironment({
    startPid: 100,
    ps: async (pid) => (pid === 100 ? { ppid: 80, args: "node helper-next.mjs" } : { ppid: 1, args: "claude" }),
    readEnv: async (pid) => (pid === 80 ? TEAM_ENV : null),
  })
  assert.deepEqual(caller, { claudePid: 80, environment: TEAM_ENV })
})

test("a matching Claude process confirms its seat, and a mismatch records needs_human", async () => {
  await withRepo(async (root, eventPath) => {
    await occupy(root)
    const ok = await confirmSeatProfile({
      repoRoot: root, seat: "chore-1", profiles: PROFILES, home: HOME, ...live(TEAM_ENV),
      paneId: "w1:p1", claudePid: 4242, eventPath,
    })
    assert.equal(ok.ok, true)
    const confirmed = (await readProgressEvents(eventPath)).findLast((event) => event.event_type === "seat_profile_confirmed")
    assert.equal(confirmed.pane_id, "w1:p1")
    assert.equal(confirmed.claude_pid, "4242")
    assert.equal(confirmed.config_dir, "~/.claude-team")

    const wrong = await confirmSeatProfile({
      repoRoot: root, seat: "chore-1", profiles: PROFILES, home: HOME, ...live(WRONG_ENV),
      paneId: "w1:p1", claudePid: 4242, eventPath,
    })
    assert.equal(wrong.ok, false)
    assert.deepEqual(needsHuman(await readProgressEvents(eventPath)).length, 1)
  })
})

test("the live Claude environment decides, even when the caller's copy matches", async () => {
  await withRepo(async (root, eventPath) => {
    await occupy(root)
    const result = await confirmSeatProfile({
      repoRoot: root, seat: "chore-1", profiles: PROFILES, home: HOME,
      environment: TEAM_ENV, ...live(WRONG_ENV), paneId: "w1:p1", claudePid: 4242, eventPath,
    })
    assert.equal(result.ok, false)
    assert.match(result.reason, /does not match/)
  })
})

test("missing seat record, unset variable, pane mismatch and missing pid all refuse", async () => {
  await withRepo(async (root, eventPath) => {
    const base = { repoRoot: root, seat: "chore-1", profiles: PROFILES, home: HOME, eventPath }
    const noRecord = await confirmSeatProfile({ ...base, ...live(TEAM_ENV), paneId: "w1:p1", claudePid: 1 })
    assert.match(noRecord.reason, /no seat record/)
    await occupy(root)
    const unset = await confirmSeatProfile({ ...base, ...live({}), paneId: "w1:p1", claudePid: 1 })
    assert.match(unset.reason, /unset/)
    const otherPane = await confirmSeatProfile({ ...base, ...live(TEAM_ENV), paneId: "w9:p9", claudePid: 1 })
    assert.match(otherPane.reason, /pane does not match/)
    const noPid = await confirmSeatProfile({ ...base, environment: TEAM_ENV, paneId: "w1:p1", claudePid: null })
    assert.match(noPid.reason, /no Claude process/)
    assert.equal(confirmations(await readProgressEvents(eventPath)).length, 0)
  })
})

test("an OpenCode seat confirms only with CLAUDE_CONFIG_DIR unset and no Claude process above it", async () => {
  await withRepo(async (root, eventPath) => {
    await occupy(root, { seat: "chore-2", paneId: "w1:p2", profile: "opencode" })
    const base = { repoRoot: root, seat: "chore-2", profiles: PROFILES, home: HOME, paneId: "w1:p2", eventPath }
    assert.equal((await confirmSeatProfile({ ...base, environment: {}, claudePid: null })).ok, true)
    assert.equal((await confirmSeatProfile({ ...base, environment: TEAM_ENV, claudePid: null })).ok, false)
    const underClaude = await confirmSeatProfile({ ...base, environment: {}, claudePid: 4242 })
    assert.match(underClaude.reason, /runs under a Claude process/)
  })
})

test("a confirmation covers only its pane, its process and its occupant", async () => {
  await withRepo(async (root, eventPath) => {
    await occupy(root)
    await confirmSeatProfile({
      repoRoot: root, seat: "chore-1", profiles: PROFILES, home: HOME, ...live(TEAM_ENV),
      paneId: "w1:p1", claudePid: 4242, eventPath,
    })
    const events = await readProgressEvents(eventPath)
    assert.equal(hasCurrentConfirmation(events, "chore-1", { paneId: "w1:p1", claudePid: 4242 }), true)
    assert.equal(hasCurrentConfirmation(events, "chore-1", { paneId: "w1:p1", claudePid: 9999 }), false)
    assert.equal(hasCurrentConfirmation(events, "chore-1", { paneId: "w2:p2" }), false)

    await occupy(root, { paneId: "w1:p3" })
    assert.equal(hasCurrentConfirmation(await readProgressEvents(eventPath), "chore-1", { paneId: "w1:p3" }), false)
  })
})

test("requireSeatProfile leaves a name with no Claude process ungated and gates a Claude seat until confirmed", async () => {
  await withRepo(async (root, eventPath) => {
    const free = await requireSeatProfile({ repoRoot: root, seat: "helper-a", profiles: PROFILES, paneId: "w1:p1", claudePid: null, eventPath })
    assert.deepEqual(free, { ok: true, gated: false })
    await occupy(root)
    const first = await requireSeatProfile({
      repoRoot: root, seat: "chore-1", profiles: PROFILES, home: HOME, ...live(TEAM_ENV), paneId: "w1:p1", claudePid: 4242, eventPath,
    })
    assert.equal(first.ok, true)
    const again = await requireSeatProfile({
      repoRoot: root, seat: "chore-1", profiles: PROFILES, home: HOME, ...live(TEAM_ENV), paneId: "w1:p1", claudePid: 4242, eventPath,
    })
    assert.equal(again.ok, true)
    assert.equal(confirmations(await readProgressEvents(eventPath)).length, 1)
    const newPid = await requireSeatProfile({
      repoRoot: root, seat: "chore-1", profiles: PROFILES, home: HOME, ...live(TEAM_ENV), paneId: "w1:p1", claudePid: 5555, eventPath,
    })
    assert.equal(newPid.ok, true)
    assert.equal(confirmations(await readProgressEvents(eventPath)).length, 2)
  })
})

test("a Claude process above a name that is not a seat is gated and refused", async () => {
  await withRepo(async (root, eventPath) => {
    const gated = await requireSeatProfile({ repoRoot: root, seat: "helper-a", profiles: PROFILES, ...live(TEAM_ENV), paneId: "w1:p1", claudePid: 4242, eventPath })
    assert.equal(gated.ok, false)
    assert.equal(gated.gated, true)
    await requireSeatProfile({ repoRoot: root, seat: "helper-a", profiles: PROFILES, ...live(TEAM_ENV), paneId: "w1:p1", claudePid: 4242, eventPath })
    assert.equal(needsHuman(await readProgressEvents(eventPath)).length, 1)
  })
})

test("the launcher refuses an unresolved or Enterprise profile before any Herdr call", async () => {
  const calls = []
  const run = async (args) => { calls.push(args); return { stdout: "{}" } }
  const common = { repoRoot: "/synthetic/repo", seat: "chore-1", model: "test-model", seats: undefined, home: HOME, run, commandEnv: { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p0", PATH: "/bin" } }
  await assert.rejects(launchClaudeSeat({ ...common, profiles: { profiles: { "claude-team": { kind: "claude" } } } }), /no configDir/)
  await assert.rejects(launchClaudeSeat({ ...common, profiles: { profiles: { "claude-team": { kind: "opencode", configDir: "~/.claude-team" } } } }), /not a Claude profile/)
  await assert.rejects(launchClaudeSeat({ ...common, profiles: { profiles: {} } }), /not a Claude profile/)
  assert.deepEqual(calls, [])
})

test("every Claude role briefing carries the confirmation step", async () => {
  const briefings = [
    ".claude/skills/chore/agents/masters.md",
    ".claude/skills/chore/agents/worker.md",
    ".claude/skills/chore/agents/tasks.md",
    "config/briefings/arch_brief.md",
  ]
  const repoRoot = new URL("..", import.meta.url)
  for (const path of briefings) {
    const text = await readFile(new URL(path, repoRoot), "utf8")
    assert.match(text, /confirm-seat-profile\.mjs/, path)
  }
})

test("a bare Claude caller on a seat with no record is gated, and needs_human is not repeated", async () => {
  await withRepo(async (root, eventPath) => {
    const base = { repoRoot: root, seat: "chore-1", profiles: PROFILES, home: HOME, ...live(TEAM_ENV), paneId: "w1:p1", claudePid: 4242, eventPath }
    const first = await requireSeatProfile(base)
    assert.equal(first.ok, false)
    assert.equal(first.gated, true)
    await requireSeatProfile(base)
    assert.equal(needsHuman(await readProgressEvents(eventPath)).length, 1)
  })
})

test("the launcher runs the production-safety check and starts a seat with model and permission args", async () => {
  const calls = []
  const run = async (args) => {
    calls.push(args)
    if (args[0] === "pane") return { stdout: JSON.stringify({ result: { pane: { pane_id: "w1:p9" } } }) }
    if (args[0] === "agent" && args[1] === "list") return { stdout: JSON.stringify({ result: { agents: [{ name: "chore-1", pane_id: "w1:p9" }] } }) }
    return { stdout: "{}" }
  }
  const common = {
    repoRoot: "/synthetic/repo", seat: "chore-1", model: "claude-haiku-5-5", home: HOME,
    stateDir: join(tmpdir(), `qa-seat-state-${process.pid}`), run,
    profiles: { profiles: { "claude-team": { kind: "claude", configDir: "~/.claude-team", masterAgentName: "claude-master", launchCommand: "~/.local/bin/claude-team", environment: {} } } },
    commandEnv: { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p0", PATH: "/bin", AWS_PROFILE: "dev" },
  }
  await assert.rejects(launchClaudeSeat({ ...common, kubeContext: async () => "prod-cluster" }), /production/)
  assert.deepEqual(calls, [])
  await withRepo(async (root) => {
    const result = await launchClaudeSeat({ ...common, repoRoot: root, seats: undefined, kubeContext: async () => "dev-cluster" })
    assert.equal(result.pane_id, "w1:p9")
    const start = calls.find((args) => args[0] === "agent" && args[1] === "start")
    assert.deepEqual(start.slice(-5), ["--", "--model", "claude-haiku-5-5", "--permission-mode", "auto"])
  })
})
