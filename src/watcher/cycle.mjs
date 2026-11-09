import { access, mkdir, readFile } from "node:fs/promises"
import { cpus, loadavg } from "node:os"
import { join, resolve } from "node:path"
import { appendProgressEvent } from "../progress-events.mjs"
import { readChoreRecords, readProgressEvents } from "../progress-board.mjs"
import { maxParallelChores, nextHelperAction } from "../helper-loop.mjs"
import { createHerdr } from "../herdr/herdr.mjs"
import { mergeReviewedQueue } from "../flow/merge-queue.mjs"
import { commitChoreRecords } from "../chore-record-auto-commit.mjs"
import { wakeExcludedNames } from "../wake-eligibility.mjs"
import { loadSeats, masterNames as seatMasterNames, seatRoster } from "../core/seats.mjs"
import { readRouterState } from "../wake-router-runtime.mjs"
import { getConfig } from "../core/config.mjs"
import { HELPER_WAKE_COOLDOWN_MS, PROTECTED_PANE_ID } from "./constants.mjs"
import { logWake, readMasterState, readState, statePaths, stateDirectory, writeState } from "./state.mjs"
import { cpuGuard } from "./steps/usage.mjs"
import { planMerge } from "./steps/merge.mjs"
import { planAgentStatusEvents } from "./steps/agent-sync.mjs"
import { notifyWaitingMaster, planBlockedNotifications, planMasterPing, queueMasterEvents } from "./steps/wake-master.mjs"
import { planHelperWakes } from "./steps/wake-helpers.mjs"

async function masterNames(repoRoot, env) {
  const names = new Set(["claude-master", ...seatMasterNames()])
  if (env.QA_DASHBOARD_MASTER_AGENT_NAME) names.add(env.QA_DASHBOARD_MASTER_AGENT_NAME)
  try {
    const profiles = JSON.parse(await readFile(join(repoRoot, "config", "profiles.json"), "utf8"))
    for (const profile of Object.values(profiles.profiles || {})) {
      if (profile.masterAgentName) names.add(profile.masterAgentName)
    }
  } catch {}
  return names
}

// One watcher cycle. The world is read once (records, log, router state, the Herdr agent list);
// the steps decide from that snapshot; the effects run in order at the end; each state file is
// written once. The merge lock, the CPU guard, the cooldowns and the pid lock are unchanged.
export async function runWatcherCycle({
  repoRoot,
  stateDir = stateDirectory(),
  herdrBin = getConfig().environment.HERDR_BIN_PATH,
  env = getConfig().environment,
  now = Date.now,
  loadAverage = loadavg,
  cpuCount = () => cpus().length,
  readEvents = readProgressEvents,
  readChores = readChoreRecords,
  nextAction = nextHelperAction,
  runMergeQueue = mergeReviewedQueue,
  commitRecords = commitChoreRecords,
  seedMasterHistory = false,
  notify = notifyWaitingMaster,
} = {}) {
  const root = resolve(repoRoot)
  const herdr = createHerdr({ bin: herdrBin, cwd: root, env: { ...env, QA_DASHBOARD_ROOT: root } })
  const paths = statePaths(stateDir)
  await mkdir(paths.directory, { recursive: true, mode: 0o700 })
  const mergeLockPath = join(root, "chores", ".merge.lock")
  try {
    await access(mergeLockPath)
    return { prompted: 0, notifications: 0, skipped: "merge lock" }
  } catch (error) {
    if (error.code !== "ENOENT") return { prompted: 0, notifications: 0, skipped: "merge lock status unavailable" }
  }
  const state = await readState(paths.state)
  const currentTime = typeof now === "function" ? now() : Number(now)
  const load = typeof loadAverage === "function" ? loadAverage() : loadAverage
  const cores = typeof cpuCount === "function" ? cpuCount() : cpuCount
  // Tests set QA_DASHBOARD_WAKE_CPU_GUARD=off so a loaded machine cannot skip the cycle under test.
  const guard = cpuGuard({ load, cores, bypass: env.QA_DASHBOARD_WAKE_CPU_GUARD === "off" })
  if (guard.skip) {
    await logWake(paths.log, guard.logEntry)
    return { prompted: 0, notifications: 0, skipped: "cpu guard", loadRatio: guard.loadRatio }
  }
  try {
    const result = await commitRecords({ repoRoot: root })
    if (result.status === "committed") {
      await logWake(paths.log, { event: "chore_records_committed", count: result.files.length })
    }
  } catch (error) {
    await logWake(paths.log, {
      event: "chore_record_commit_failed",
      error: String(error?.message || error).replace(/[\r\n]+/g, " ").slice(0, 180),
    })
  }

  const eventsPath = join(root, "chores", "events.jsonl")
  const masterStatePath = join(paths.directory, "helper-wake-master-state.json")
  const [events, chores] = await Promise.all([
    readEvents(eventsPath),
    readChores(join(root, "chores", "wip")),
  ])
  const routerState = env.QA_DASHBOARD_WAKE_MODE === "poll"
    ? null
    : await readRouterState(join(paths.directory, "helper-wake-router-state.json"))

  // Blocked-chore notifications are written before the merge check, as they always were.
  const notifications = planBlockedNotifications({ chores, events, state, now: currentTime })
  for (const event of notifications) {
    await appendProgressEvent(event, { eventPath: eventsPath, now: new Date(currentTime) })
  }
  const notificationCount = notifications.length

  let lockFree = false
  try { await access(mergeLockPath) }
  catch (error) { if (error.code === "ENOENT") lockFree = true; else throw error }
  const merge = planMerge({ chores, lockFree })
  if (merge.run) {
    try {
      const result = await runMergeQueue({ repoRoot: root, agentName: "helper-wake" })
      await writeState(paths.state, state)
      await logWake(paths.log, { event: "merge_queue_run", merged: result.merged || 0 })
      return { prompted: 0, notifications: notificationCount, merged: result.merged || 0, mergeQueueResults: result.results || [] }
    } catch {
      await writeState(paths.state, state)
      await logWake(paths.log, { event: "merge_queue_failed" })
      return { prompted: 0, notifications: notificationCount, merged: 0, skipped: "merge queue failed" }
    }
  }

  const masterState = await readMasterState(masterStatePath)
  queueMasterEvents(events, masterState, chores, {
    seed: seedMasterHistory,
    explicitEventId: env.QA_DASHBOARD_WAKE_EVENT_ID || null,
  })
  state.prompts = Object.fromEntries(Object.entries(state.prompts)
    .filter(([, timestamp]) => Number.isFinite(Number(timestamp)) && currentTime - Number(timestamp) < HELPER_WAKE_COOLDOWN_MS))
  state.actions = Object.fromEntries(Object.entries(state.actions)
    .filter(([, timestamp]) => Number.isFinite(Number(timestamp)) && currentTime - Number(timestamp) < HELPER_WAKE_COOLDOWN_MS))

  let agents
  try {
    agents = await herdr.list()
  } catch {
    await writeState(masterStatePath, masterState)
    await writeState(paths.state, state)
    return { prompted: 0, notifications: notificationCount, skipped: "agent list unavailable", agentListUnavailable: true }
  }

  const statusEvents = planAgentStatusEvents({ agents, events, now: new Date(currentTime) })
  for (const event of statusEvents) {
    events.push(await appendProgressEvent(event, { eventPath: eventsPath, now: new Date(currentTime) }))
  }
  const masters = await masterNames(root, env)
  const excluded = wakeExcludedNames(env)
  const seats = await loadSeats(join(root, "config", "seats.json"))
  const roster = seatRoster(events, agents, seats)

  const ping = planMasterPing({ state: masterState, chores, agents, env, now: currentTime })
  if (ping.notify) {
    try {
      await notify(ping.count)
      masterState.lastDesktopNotificationAt = currentTime
    } catch {
      await logWake(paths.log, { event: "master_desktop_notification_failed", item_count: ping.count })
    }
  }
  if (ping.ping) {
    try {
      await herdr.prompt("claude-master", ping.ping.message)
      masterState.lastMasterPingAt = currentTime
      for (const eventId of Object.keys(masterState.masterQueue)) {
        masterState.masterPrompted[eventId] = currentTime
        delete masterState.masterQueue[eventId]
      }
      await logWake(paths.log, { event: "master_pinged", blocked: ping.ping.blocked, asks: ping.ping.asks })
    } catch {
      await logWake(paths.log, { event: "master_ping_failed", blocked: ping.ping.blocked, asks: ping.ping.asks })
    }
  }

  const helpers = planHelperWakes({
    agents,
    roster,
    masters,
    excluded,
    chores,
    events,
    nextAction,
    routerState,
    state,
    now: currentTime,
    root,
    maxParallel: maxParallelChores(env.QA_DASHBOARD_MAX_PARALLEL_CHORES),
    protectedPaneId: PROTECTED_PANE_ID,
  })
  let prompted = 0
  let skipped = helpers.skipped
  for (const prompt of helpers.prompts) {
    try {
      await herdr.prompt(prompt.herdrAgent, prompt.message)
      prompted += 1
      await logWake(paths.log, {
        event: "helper_prompted", agent: prompt.identity, herdr_agent: prompt.herdrAgent, slug: prompt.slug, action: prompt.actionName,
      })
    } catch {
      delete state.prompts[prompt.actionKey]
      delete state.actions[prompt.sharedActionKey]
      skipped += 1
      await logWake(paths.log, { event: "helper_prompt_failed", agent: prompt.herdrAgent, slug: prompt.slug, action: prompt.actionName })
    }
  }
  await writeState(masterStatePath, masterState)
  await writeState(paths.state, state)
  return { prompted, notifications: notificationCount, agentStatuses: statusEvents.length, skipped }
}
