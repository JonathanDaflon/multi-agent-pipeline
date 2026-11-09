import { execFile } from "node:child_process"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { promisify } from "node:util"
import { appendManagedEvent } from "./core/event-types.mjs"
import { acquireEventLogDecisionLock } from "./core/decision-writer.mjs"
import { loadSeats, parseSeat } from "./core/seats.mjs"
import { readProgressEvents } from "./progress-board.mjs"

const execFileAsync = promisify(execFile)
const CLAUDE_PROFILE = "claude-team"
const CLAUDE_BINARY = /^claude(?:-[\w.-]+)?$/
const MAX_ANCESTORS = 12
const MAX_PS_OUTPUT = 64 * 1024 * 1024

export function expandHome(path, home) {
  return String(path).replace(/^~(?=\/)/, home)
}

// Hard fail: only claude-team may run a Claude seat, and only with a config dir.
// Enterprise clears CLAUDE_CONFIG_DIR, so its seats cannot prove the dir they run on.
export function assertClaudeSeatProfile(profileName, configDir) {
  if (profileName !== CLAUDE_PROFILE) throw new Error(`Claude seats accept only ${CLAUDE_PROFILE}; refusing ${profileName}`)
  if (typeof configDir !== "string" || !configDir) throw new Error(`profile ${profileName} has no configDir`)
  return configDir
}

// Verify, never infer: the variable must be set and must name the profile's config dir.
export function verifyClaudeEnvironment({ profileName, configDir, home = homedir(), environment }) {
  const expected = assertClaudeSeatProfile(profileName, configDir)
  if (!environment || typeof environment !== "object") throw new Error("the Claude environment could not be read")
  const actual = environment.CLAUDE_CONFIG_DIR
  if (!actual) throw new Error("CLAUDE_CONFIG_DIR is unset")
  if (expandHome(actual, home) !== expandHome(expected, home)) {
    throw new Error(`CLAUDE_CONFIG_DIR does not match the ${profileName} profile (${expected})`)
  }
  return expected
}

function isClaudeProcess(args) {
  const argv0 = String(args || "").trim().split(/\s+/)[0] || ""
  return CLAUDE_BINARY.test(basename(argv0)) || argv0.includes("/claude/versions/")
}

async function defaultPs(pid) {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "ppid=,args=", "-p", String(pid)], { encoding: "utf8" })
    const match = stdout.trim().match(/^(\d+)\s+(.*)$/)
    return match ? { ppid: Number(match[1]), args: match[2] } : null
  } catch {
    return null
  }
}

// The Claude process that runs this shell: the first ancestor whose command is claude.
export async function claudeAncestorPid(startPid, { ps = defaultPs } = {}) {
  let current = startPid
  for (let depth = 0; depth < MAX_ANCESTORS && current > 1; depth += 1) {
    const row = await ps(current)
    if (!row) return null
    if (isClaudeProcess(row.args)) return current
    current = row.ppid
  }
  return null
}

async function defaultProcessText(pid) {
  try {
    // eww adds the environment after the command line; the single pid keeps the output to one line.
    const { stdout } = await execFileAsync("ps", ["eww", "-o", "args=", "-p", String(pid)], {
      encoding: "utf8", maxBuffer: MAX_PS_OUTPUT,
    })
    return stdout
  } catch {
    return null
  }
}

// The live environment of a running process, read from the process itself (ps eww).
// Returns null when the process cannot be read; otherwise the variables the verifier uses.
export async function processEnvironment(pid, { ps = defaultProcessText } = {}) {
  const text = await ps(pid)
  if (text === null || text === undefined) return null
  const match = String(text).match(/(?:^|\s)CLAUDE_CONFIG_DIR=(\S*)/)
  return match ? { CLAUDE_CONFIG_DIR: match[1] } : {}
}

// The Claude process above this shell and its live environment, for the scripts that record or claim.
export async function callerClaudeEnvironment({ startPid = process.ppid, ps, readEnv = processEnvironment } = {}) {
  const claudePid = await claudeAncestorPid(startPid, ps ? { ps } : undefined)
  const environment = claudePid ? await readEnv(claudePid) : null
  return { claudePid, environment }
}

export function latestSeatRecord(events, seat) {
  return [...events].reverse().find((event) => event.seat === seat
    && ["seat_occupied", "seat_vacated"].includes(event.event_type)) || null
}

// A confirmation counts only while it is newer than the seat's occupancy record,
// so a new occupant needs a new confirmation.
export function hasCurrentConfirmation(events, seat, { paneId, claudePid } = {}) {
  const confirmationIndex = events.findLastIndex((event) => event.event_type === "seat_profile_confirmed" && event.seat === seat)
  if (confirmationIndex < 0) return false
  const confirmation = events[confirmationIndex]
  const recordIndex = events.findLastIndex((event) => event.seat === seat
    && ["seat_occupied", "seat_vacated"].includes(event.event_type))
  if (recordIndex > confirmationIndex) return false
  if (paneId !== undefined && confirmation.pane_id !== paneId) return false
  if (claudePid !== undefined && String(confirmation.claude_pid) !== String(claudePid)) return false
  return true
}

function seatProblem({ parsed, record, environment, paneId, claudePid, profiles, home }) {
  if (!parsed) return "unknown seat"
  if (!record || record.event_type !== "seat_occupied") return "no seat record"
  if (!paneId) return "the pane id is unset"
  if (paneId !== record.pane_id) return "the pane does not match the seat record"
  if (record.profile === "opencode") {
    if (claudePid) return "an OpenCode seat runs under a Claude process"
    if (!environment || typeof environment !== "object") return "the environment could not be read"
    return environment.CLAUDE_CONFIG_DIR ? "an OpenCode seat has CLAUDE_CONFIG_DIR set" : null
  }
  if (record.profile !== CLAUDE_PROFILE) return `profile ${record.profile} is not accepted on a seat`
  if (!claudePid) return "no Claude process runs this shell"
  try {
    verifyClaudeEnvironment({
      profileName: record.profile,
      configDir: profiles?.profiles?.[record.profile]?.configDir,
      home,
      environment,
    })
  } catch (error) {
    return error.message
  }
  return null
}

// Confirm that the calling shell's Claude process runs on the profile its seat was claimed with.
// A Claude seat is checked against the live environment of that process, not the caller's copy.
// A match appends seat_profile_confirmed; anything else appends needs_human.
export async function confirmSeatProfile({
  repoRoot,
  seat,
  profiles,
  home = homedir(),
  environment,
  paneId,
  claudePid,
  seats: suppliedSeats,
  readProcessEnvironment = processEnvironment,
  eventPath = join(repoRoot, "chores", "events.jsonl"),
  now = new Date(),
}) {
  const seats = suppliedSeats || await loadSeats(join(repoRoot, "config", "seats.json"))
  const parsed = parseSeat(seat, seats)
  const release = await acquireEventLogDecisionLock(eventPath)
  if (!release) throw new Error("seat profile check timed out waiting for the event lock")
  try {
    const events = await readProgressEvents(eventPath)
    const record = latestSeatRecord(events, seat)
    const live = claudePid ? await readProcessEnvironment(claudePid) : environment
    const reason = seatProblem({ parsed, record, environment: live, paneId, claudePid, profiles, home })
    if (reason) {
      // One needs_human per problem: skip it when the same one is already open for this occupancy.
      const recordIndex = events.findLastIndex((event) => event.seat === seat
        && ["seat_occupied", "seat_vacated"].includes(event.event_type))
      const openIndex = events.findLastIndex((event) => event.event_type === "needs_human"
        && event.work_id === seat && event.kind === "seat_profile" && event.reason === reason)
      if (openIndex <= recordIndex) {
        await appendManagedEvent({
          event_type: "needs_human",
          work_id: seat,
          item_id: seat,
          source_agent: seat,
          kind: "seat_profile",
          reason,
          proposed_answer: "Relaunch the seat through the Claude seat launcher, then confirm it again.",
          summary: `Seat ${seat} failed its profile check: ${reason}`,
        }, { eventPath, now })
      }
      return { ok: false, seat, reason }
    }
    const isClaude = record.profile === CLAUDE_PROFILE
    await appendManagedEvent({
      event_type: "seat_profile_confirmed",
      seat,
      item_id: seat,
      work_id: seat,
      source_agent: seat,
      agent_name: record.agent_name,
      pane_id: paneId,
      profile: record.profile,
      config_dir: isClaude ? profiles.profiles[record.profile].configDir : null,
      claude_pid: isClaude ? String(claudePid) : null,
      summary: `Seat ${seat} confirmed on ${record.profile}`,
    }, { eventPath, now })
    return { ok: true, seat, profile: record.profile, pane_id: paneId }
  } finally {
    await release()
  }
}

// Gate for helper-next: a configured seat that is Claude acts only with a current confirmation.
// A Claude ancestor process gates any name, seat or not, so a bare claude caller cannot slip past.
// Other names and OpenCode seats are not gated. A missing confirmation is checked now and recorded if it matches.
export async function requireSeatProfile({
  repoRoot,
  seat,
  profiles,
  home = homedir(),
  environment,
  paneId,
  claudePid,
  seats,
  readProcessEnvironment,
  eventPath = join(repoRoot, "chores", "events.jsonl"),
  now,
}) {
  const seatConfig = seats || await loadSeats(join(repoRoot, "config", "seats.json"))
  const isSeat = Boolean(parseSeat(seat, seatConfig))
  if (!isSeat && !claudePid) return { ok: true, gated: false }
  const events = await readProgressEvents(eventPath)
  const record = isSeat ? latestSeatRecord(events, seat) : null
  const claudeSeat = Boolean(record?.profile?.startsWith("claude") || claudePid || (!record && environment?.CLAUDE_CONFIG_DIR))
  if (!claudeSeat) return { ok: true, gated: false }
  if (hasCurrentConfirmation(events, seat, { paneId, claudePid })) return { ok: true, gated: true }
  return { ...await confirmSeatProfile({
    repoRoot, seat, profiles, home, environment, paneId, claudePid, seats, readProcessEnvironment, eventPath, now,
  }), gated: true }
}
