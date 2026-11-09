import { randomUUID } from "node:crypto"
import { watch as watchFile } from "node:fs"
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { execFile } from "node:child_process"
import { cpus, loadavg } from "node:os"
import { dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import { appendProgressEvent } from "./progress-events.mjs"
import { readChoreRecords, readProgressEvents } from "./progress-board.mjs"
import { getConfig } from "./core/config.mjs"
import { nextHelperAction } from "./helper-loop.mjs"
import { choreResumeOwner } from "./chore-status.mjs"
import { createHerdr } from "./herdr/herdr.mjs"
import { loadSeats, parseSeat, seatRoster } from "./core/seats.mjs"
import {
  isMasterRole,
  isMaxPriority,
  masterSeatNames,
  pendingWakePairs,
  taskMasterSeat,
  WAKE_PENDING_FRICTION_MS,
  WAKE_PENDING_RECHECK_INTERVAL_MS,
  WAKE_PROMPT_INTERVAL_MS,
  idleActionEvent,
  wakeAgentEligible,
  wakePairKey,
  wakePrompt,
  wakeTargetsForEvent,
} from "./wake-router.mjs"

const execFileAsync = promisify(execFile)
// Machine-wide load, not ours. Keep in step with src/helper-wake.mjs.
const HELPER_WAKE_CPU_THRESHOLD = 1.5
export const WAKE_WAIT_RESTART_GUARD_MS = 250

async function logWake(logPath, entry) {
  await appendFile(logPath, `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`, {
    encoding: "utf8",
    mode: 0o600,
  })
}

// The real message of a failure, one line and short, so the log says why a cycle or wait failed.
function errorText(error) {
  return String(error?.message || error || "unknown error").replace(/\s+/g, " ").slice(0, 200)
}

function cpuLoadRatio(loadAverage = loadavg(), cpuCount = cpus().length) {
  const firstMinuteLoad = Number(Array.isArray(loadAverage) ? loadAverage[0] : loadAverage)
  const cores = Number(cpuCount)
  if (!Number.isFinite(firstMinuteLoad) || !Number.isFinite(cores) || cores < 1) return Infinity
  return firstMinuteLoad / cores
}

// Masters come from the seats: every master-role seat and its occupant. A master
// launched from a profile but not yet seated is still kept out of helper wakes.
// The environment is never consulted, so a watcher started from a master's pane
// does not turn that master into "not a recipient".
async function masterNames(repoRoot, { seats, events = [], agents = [] } = {}) {
  const names = masterSeatNames(seatRoster(events, agents, seats), seats)
  try {
    const profiles = JSON.parse(await readFile(join(repoRoot, "config", "profiles.json"), "utf8"))
    for (const profile of Object.values(profiles.profiles || {})) {
      if (profile.masterAgentName) names.add(profile.masterAgentName)
    }
  } catch {}
  return names
}

function routerStatePath(stateDir) {
  return join(stateDir, "helper-wake-router-state.json")
}

export async function readRouterState(path) {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"))
    return {
      cursor: parsed.cursor && Number.isInteger(parsed.cursor.byte_offset)
        ? { byte_offset: parsed.cursor.byte_offset, last_event_id: parsed.cursor.last_event_id || null }
        : null,
      pending: parsed.pending && typeof parsed.pending === "object" ? parsed.pending : {},
      delivered: parsed.delivered && typeof parsed.delivered === "object" ? parsed.delivered : {},
      last_prompt_by_agent: parsed.last_prompt_by_agent && typeof parsed.last_prompt_by_agent === "object"
        ? parsed.last_prompt_by_agent : {},
      friction_logged: parsed.friction_logged && typeof parsed.friction_logged === "object"
        ? parsed.friction_logged : {},
    }
  } catch {
    return { cursor: null, pending: {}, delivered: {}, last_prompt_by_agent: {}, friction_logged: {} }
  }
}

async function writeRouterState(path, state) {
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, path)
}

async function completeLogCursor(eventPath) {
  let contents
  try { contents = await readFile(eventPath) }
  catch (error) {
    if (error.code === "ENOENT") return { byte_offset: 0, last_event_id: null }
    throw error
  }
  const end = contents.lastIndexOf(0x0a)
  const byteOffset = end < 0 ? 0 : end + 1
  let lastEventId = null
  if (end >= 0) {
    const complete = contents.subarray(0, byteOffset).toString("utf8").split(/\r?\n/)
    for (let index = complete.length - 1; index >= 0; index -= 1) {
      if (!complete[index].trim()) continue
      try {
        lastEventId = JSON.parse(complete[index]).event_id || null
        if (lastEventId) break
      } catch {}
    }
  }
  // Keep an unterminated final line at its start so the next append can finish it.
  return { byte_offset: byteOffset, last_event_id: lastEventId }
}

async function readAppendedEvents(eventPath, cursor) {
  let contents
  try { contents = await readFile(eventPath) }
  catch (error) {
    if (error.code === "ENOENT") return { events: [], cursor }
    throw error
  }
  let offset = cursor.byte_offset
  if (contents.length < offset) {
    // An append-only log should not shrink. If it does, seed at its end and do not replay history.
    return { events: [], cursor: await completeLogCursor(eventPath) }
  }
  const appended = contents.subarray(offset)
  const newline = appended.lastIndexOf(0x0a)
  if (newline < 0) return { events: [], cursor }
  const complete = appended.subarray(0, newline + 1).toString("utf8")
  const events = []
  let lastEventId = cursor.last_event_id
  for (const line of complete.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const event = JSON.parse(line)
      events.push(event)
      if (event.event_id) lastEventId = event.event_id
    } catch {}
  }
  return {
    events,
    cursor: { byte_offset: offset + newline + 1, last_event_id: lastEventId },
  }
}

async function wakeSubscriptions(repoRoot) {
  try {
    const parsed = JSON.parse(await readFile(join(repoRoot, "config", "subscriptions.json"), "utf8"))
    return Array.isArray(parsed.subscriptions) ? parsed.subscriptions : []
  } catch {
    return []
  }
}

async function logMissedWake({ repoRoot, env, eventId }) {
  try {
    await execFileAsync(process.execPath, [
      join(repoRoot, "scripts", "log-friction.mjs"),
      "--class", "missed_wake",
      "--layer", "helper",
      "--item", eventId,
      "--recurrence-key", "reviewer-wake-latency",
      "--agent", "helper-wake",
    ], {
      cwd: repoRoot,
      env: { ...env, QA_DASHBOARD_ROOT: repoRoot },
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 64 * 1024,
    })
    return true
  } catch {
    return false
  }
}

export async function runWakeRouterCycle({ repoRoot, stateDir, env = getConfig().environment, herdrBin, now = Date.now, loadAverage = loadavg, cpuCount = () => cpus().length, idleAgent = null, idleIdentity = null, idleStatus = null }) {
  const root = resolve(repoRoot)
  const statePath = routerStatePath(stateDir)
  const eventPath = join(root, "chores", "events.jsonl")
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  const state = await readRouterState(statePath)
  const currentTime = typeof now === "function" ? now() : Number(now)
  const load = typeof loadAverage === "function" ? loadAverage() : loadAverage
  const cores = typeof cpuCount === "function" ? cpuCount() : cpuCount
  const loadRatio = cpuLoadRatio(load, cores)
  if (loadRatio > HELPER_WAKE_CPU_THRESHOLD) {
    await logWake(join(stateDir, "helper-wake.log"), {
      event: "cpu_guard_skip",
      load_1m: Number(Array.isArray(load) ? load[0] : load),
      cpu_count: Number(cores),
      load_ratio: Number.isFinite(loadRatio) ? Number(loadRatio.toFixed(3)) : null,
    })
    return { prompted: 0, pending: Object.keys(state.pending).length, skipped: "cpu guard" }
  }

  const cursor = state.cursor || await completeLogCursor(eventPath)
  const result = await readAppendedEvents(eventPath, cursor)
  state.cursor = result.cursor
  const eventsPathEvents = await readProgressEvents(eventPath)
  const chores = await readChoreRecords(join(root, "chores", "wip"))
  const subscriptions = await wakeSubscriptions(root)
  const seats = await loadSeats(join(root, "config", "seats.json"))
  const taskMaster = taskMasterSeat(seats)
  if (result.events.length) {
    let agents
    let masters
    try {
      agents = await createHerdr({ bin: herdrBin, cwd: root, env: { ...env, QA_DASHBOARD_ROOT: root } }).list()
      masters = await masterNames(root, { seats, events: eventsPathEvents, agents })
    } catch {
      await logWake(join(stateDir, "helper-wake.log"), { event: "router_route_failed" })
      return { prompted: 0, pending: Object.keys(state.pending).length, skipped: "event routing unavailable" }
    }
    for (const event of result.events) {
      const owner = event.event_type === "chore_status_changed"
        ? choreResumeOwner(eventsPathEvents, event.item_id)
        : null
      const targets = wakeTargetsForEvent(event, {
        subscriptions,
        agents,
        events: eventsPathEvents,
        owner,
        masterNames: masters,
        env,
        seats,
        taskMasterName: taskMaster,
        chores,
      })
      for (const target of targets) {
        const key = wakePairKey(target.event_id, target.agent)
        if (state.delivered[key] || state.pending[key]) continue
        state.pending[key] = {
          ...target,
          item_id: event.item_id,
          item_type: event.item_type,
          work_id: event.work_id || event.item_id,
          work_type: event.work_type || event.item_type,
          created_at: currentTime,
        }
      }
    }
  }

  if (idleAgent && ["idle", "done"].includes(idleStatus)) {
    try {
      const [agents, chores] = await Promise.all([
        createHerdr({ bin: herdrBin, cwd: root, env: { ...env, QA_DASHBOARD_ROOT: root } }).list(),
        readChoreRecords(join(root, "chores", "wip")),
      ])
      const masters = await masterNames(root, { seats, events: eventsPathEvents, agents })
      const found = agents.find((candidate) => (candidate.name || candidate.agent_name) === idleAgent)
      const agent = found && { ...found, agent_status: idleStatus }
      const seatEntry = agent && seatRoster(eventsPathEvents, agents, seats)
        .find((entry) => entry.occupant?.pane_id === (agent.pane_id || agent.paneId) && entry.alive)
      const identity = idleIdentity || seatEntry?.seat || idleAgent
      const profileAgent = seatEntry?.occupant ? { ...agent, profile: seatEntry.occupant.profile } : agent
      if (agent && wakeAgentEligible(profileAgent, {
        events: eventsPathEvents,
        masterNames: masters,
        env,
        // Only the task-master seat keeps its idle check; the work manager never takes helper actions.
        wakeAsMaster: seatEntry?.role === "task-master" || identity === taskMaster,
      })) {
        const action = nextHelperAction({ agentName: identity, chores, events: eventsPathEvents, repoRoot: root, seats })
        const sourceEvent = idleActionEvent(eventsPathEvents, identity, action)
        if (sourceEvent) {
          const key = wakePairKey(sourceEvent.event_id, identity)
          if (!state.delivered[key] && !state.pending[key]) {
            state.pending[key] = {
              event_id: sourceEvent.event_id,
              agent: identity,
              target_agent: idleAgent,
              topic: "agent_idle",
              item_id: action.slug,
              item_type: "chore",
              work_id: sourceEvent.work_id || action.slug,
              work_type: "chore",
              created_at: currentTime,
            }
          }
        }
      }
    } catch {
      await logWake(join(stateDir, "helper-wake.log"), { event: "router_idle_action_failed", agent: idleAgent })
    }
  }
  await writeRouterState(statePath, state)

  if (!Object.keys(state.pending).length) return { prompted: 0, pending: 0 }
  let agents
  try {
    agents = await createHerdr({ bin: herdrBin, cwd: root, env: { ...env, QA_DASHBOARD_ROOT: root } }).list()
  } catch {
    await logWake(join(stateDir, "helper-wake.log"), { event: "router_agent_list_failed" })
    return { prompted: 0, pending: Object.keys(state.pending).length, skipped: "agent list unavailable" }
  }

  const masters = await masterNames(root, { seats, events: eventsPathEvents, agents })
  const roster = seatRoster(eventsPathEvents, agents, seats)
  const eventById = new Map(eventsPathEvents.map((event) => [event.event_id, event]))
  let prompted = 0
  const names = [...new Set(Object.values(state.pending).map((pair) => pair.agent))]
  for (const name of names) {
    const seat = parseSeat(name, seats)
    const seatEntry = seat ? roster.find((entry) => entry.seat === name) : null
    const targetAgentName = seatEntry?.occupant?.agent_name
      || pendingWakePairs(state.pending, name)[0]?.target_agent
      || name
    const agent = agents.find((candidate) => seatEntry?.occupant?.pane_id
      ? (candidate.pane_id || candidate.paneId) === seatEntry.occupant.pane_id
      : (candidate.name || candidate.agent_name) === targetAgentName)
    const pairs = pendingWakePairs(state.pending, name)
    const profileAgent = seatEntry?.occupant ? { ...agent, profile: seatEntry.occupant.profile } : agent
    if ((seat && (!seatEntry?.occupant || !seatEntry.alive)) || !agent || !wakeAgentEligible(profileAgent, {
      events: eventsPathEvents,
      masterNames: masters,
      env,
      requireIdle: true,
      // A wake addressed to a master-role seat reaches its occupant.
      wakeAsMaster: isMasterRole(seatEntry?.role),
    })) continue

    for (const pair of pairs) {
      if (!state.friction_logged[pair.key] && currentTime - pair.created_at >= WAKE_PENDING_FRICTION_MS) {
        if (await logMissedWake({ repoRoot: root, env, eventId: pair.event_id })) {
          state.friction_logged[pair.key] = currentTime
        }
      }
    }
    const lastPrompt = Number(state.last_prompt_by_agent[name] || 0)
    // A max-priority wake (a queued task) skips the prompt interval.
    if (lastPrompt && currentTime - lastPrompt < WAKE_PROMPT_INTERVAL_MS && !pairs.some(isMaxPriority)) continue

    // Reserve all pairs before prompting. This write-ahead mark guarantees at-most-once delivery across restarts.
    for (const pair of pairs) {
      state.delivered[pair.key] = { ...pair, delivered_at: currentTime }
      delete state.pending[pair.key]
    }
    state.last_prompt_by_agent[name] = currentTime
    await writeRouterState(statePath, state)
    try {
      const promptPairs = pairs.map((pair) => ({ ...pair, event: eventById.get(pair.event_id) }))
      await createHerdr({ bin: herdrBin, cwd: root, env: { ...env, QA_DASHBOARD_ROOT: root } })
        .prompt(targetAgentName, wakePrompt(promptPairs, root, name))
      prompted += 1
      await logWake(join(stateDir, "helper-wake.log"), {
        event: "router_delivery_sent", agent: name, pair_count: pairs.length,
      })
    } catch {
      for (const pair of pairs) {
        delete state.delivered[pair.key]
        state.pending[pair.key] = pair
      }
      delete state.last_prompt_by_agent[name]
      await writeRouterState(statePath, state)
      await logWake(join(stateDir, "helper-wake.log"), { event: "router_delivery_failed", agent: name })
      continue
    }
    for (const pair of pairs) {
      try {
        const sourceEvent = eventById.get(pair.event_id)
        await appendProgressEvent({
          event_type: "delivery_sent",
          item_type: pair.item_type || "chore",
          item_id: pair.item_id || sourceEvent?.item_id || pair.event_id,
          work_id: pair.work_id || pair.item_id || pair.event_id,
          work_type: pair.work_type || pair.item_type || "chore",
          source_agent: "helper-wake",
          source: "helper-wake",
          agent_name: name,
          assigned_agent: name,
          parent_event_id: pair.event_id,
          status: "sent",
          title: pair.topic,
          summary: `Wake topic ${pair.topic} delivered to ${name} for event ${pair.event_id}`,
        }, { eventPath })
      } catch {
        await logWake(join(stateDir, "helper-wake.log"), {
          event: "router_delivery_event_failed", agent: name,
        })
      }
    }
  }
  await writeRouterState(statePath, state)
  return { prompted, pending: Object.keys(state.pending).length }
}

export async function startWakeRouterWatcher({
  repoRoot,
  stateDir,
  env,
  herdrBin,
  now,
  loadAverage,
  cpuCount,
  watchFactory = watchFile,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  waitForAgent,
  sleep = (milliseconds) => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds)),
  waitRestartGuardMs = WAKE_WAIT_RESTART_GUARD_MS,
}) {
  const eventPath = join(resolve(repoRoot), "chores", "events.jsonl")
  await mkdir(dirname(eventPath), { recursive: true, mode: 0o700 })
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  await appendFile(eventPath, "", { encoding: "utf8", mode: 0o600 })
  const statePath = routerStatePath(stateDir)
  const state = await readRouterState(statePath)
  if (!state.cursor) {
    state.cursor = await completeLogCursor(eventPath)
    await writeRouterState(statePath, state)
  }
  let watcher
  let debounce
  let pendingCheck
  let running = Promise.resolve()
  let syncingWaiters = Promise.resolve()
  let closed = false
  const client = createHerdr({ bin: herdrBin, cwd: resolve(repoRoot), env: { ...env, QA_DASHBOARD_ROOT: resolve(repoRoot) } })
  const awaitAgent = waitForAgent || ((name, options) => client.wait(name, options))
  const waiters = new Map()
  const clearPendingCheck = () => {
    if (!pendingCheck) return
    clearTimer(pendingCheck)
    pendingCheck = null
  }
  const updatePendingCheck = (count) => {
    if (!count) {
      clearPendingCheck()
      return
    }
    if (pendingCheck || closed) return
    pendingCheck = setTimer(() => {
      pendingCheck = null
      queueCycle()
    }, WAKE_PENDING_RECHECK_INTERVAL_MS)
    pendingCheck.unref?.()
  }

  const syncWaiters = () => {
    syncingWaiters = syncingWaiters.then(async () => {
      if (closed) return
      const load = typeof loadAverage === "function" ? loadAverage() : loadAverage
      const cores = typeof cpuCount === "function" ? cpuCount() : cpuCount
      if (cpuLoadRatio(load, cores) > HELPER_WAKE_CPU_THRESHOLD) return

      let agents
      let events
      let masters
      let taskMaster
      let seats
      try {
        [agents, events, seats] = await Promise.all([
          client.list(),
          readProgressEvents(eventPath),
          loadSeats(join(resolve(repoRoot), "config", "seats.json")),
        ])
        masters = await masterNames(resolve(repoRoot), { seats, events, agents })
        taskMaster = taskMasterSeat(seats)
      } catch {
        await logWake(join(stateDir, "helper-wake.log"), { event: "router_waiter_sync_failed" })
        return
      }

      const eligible = new Map()
      const roster = seatRoster(events, agents, seats)
      for (const agent of agents) {
        const name = agent.name || agent.agent_name
        const paneId = agent.pane_id || agent.paneId
        const seatEntry = roster.find((entry) => entry.occupant?.pane_id === paneId && entry.alive)
        const identity = seatEntry?.seat || name
        const profileAgent = seatEntry?.occupant ? { ...agent, profile: seatEntry.occupant.profile } : agent
        if (name && wakeAgentEligible(profileAgent, {
          events,
          masterNames: masters,
          env: env || getConfig().environment,
          wakeAsMaster: seatEntry?.role === "task-master" || identity === taskMaster,
        })) {
          eligible.set(name, { agent, identity })
        }
      }
      for (const [name, waiter] of waiters) {
        if (!eligible.has(name)) {
          waiter.controller.abort()
          waiters.delete(name)
        }
      }
      for (const [name, assignment] of eligible) {
        if (waiters.has(name)) continue
        const controller = new AbortController()
        const waiter = { controller, promise: null }
        waiter.promise = (async () => {
          while (!closed && !controller.signal.aborted) {
            try {
              const status = await awaitAgent(name, { signal: controller.signal })
              if (["idle", "done"].includes(status)) await queueCycle({ agent: name, identity: assignment.identity, status })
            } catch (error) {
              if (controller.signal.aborted || closed) break
              await logWake(join(stateDir, "helper-wake.log"), { event: "router_wait_failed", agent: name, error: errorText(error) })
            }
            if (!closed && !controller.signal.aborted) await sleep(waitRestartGuardMs)
          }
        })().finally(() => {
          if (waiters.get(name) === waiter) waiters.delete(name)
        })
        waiters.set(name, waiter)
      }
    }).catch(async (error) => {
      await logWake(join(stateDir, "helper-wake.log"), { event: "router_waiter_sync_failed", error: errorText(error) }).catch(() => {})
    })
    return syncingWaiters
  }

  const queueCycle = (idleWake = null) => {
    if (closed) return
    running = running.then(async () => {
      const result = await runWakeRouterCycle({
        repoRoot, stateDir, env, herdrBin, now, loadAverage, cpuCount,
        idleAgent: idleWake?.agent || null,
        idleIdentity: idleWake?.identity || null,
        idleStatus: idleWake?.status || null,
      })
      updatePendingCheck(result.pending || 0)
      await syncWaiters()
    }).catch(async (error) => {
      await logWake(join(stateDir, "helper-wake.log"), { event: "router_cycle_failed", error: errorText(error) }).catch(() => {})
      updatePendingCheck(1)
    })
    return running
  }
  const run = () => {
    if (closed) return
    clearTimer(debounce)
    debounce = setTimer(() => {
      debounce = null
      queueCycle()
    }, 500)
    debounce.unref?.()
  }
  try {
    watcher = watchFactory(eventPath, { persistent: false }, run)
    watcher.on("error", () => {
      void logWake(join(stateDir, "helper-wake.log"), { event: "router_watch_failed" }).catch(() => {})
    })
  } catch {
    void logWake(join(stateDir, "helper-wake.log"), { event: "router_watch_failed" }).catch(() => {})
  }
  const initialResult = await runWakeRouterCycle({ repoRoot, stateDir, env, herdrBin, now, loadAverage, cpuCount })
  updatePendingCheck(initialResult.pending || 0)
  await syncWaiters()
  return {
    flush() {
      return running
    },
    async close() {
      closed = true
      clearTimer(debounce)
      clearPendingCheck()
      watcher?.close()
      for (const waiter of waiters.values()) waiter.controller.abort()
      await running
      await syncingWaiters
      await Promise.allSettled([...waiters.values()].map((waiter) => waiter.promise))
    },
  }
}
