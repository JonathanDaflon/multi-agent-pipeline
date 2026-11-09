// The world a layer-health view is computed from. Shared by the script and the
// server. Only status scalars are read from task folders; nothing else leaves them.
import { access, readdir, readFile, stat } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { createHerdr } from "./herdr/herdr.mjs"
import { parseWatcherPidRecord } from "./helper-wake-restart.mjs"
import { agentState, herdrAgentStatus } from "./agent-state.mjs"
import { readChoreRecords, readProgressEvents } from "./progress-board.mjs"
import { loadStatusMap } from "./core/status-map.mjs"
import { getConfig } from "./core/config.mjs"
import { masterNames as seatMasterNames } from "./core/seats.mjs"

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/

async function statusScalar(path) {
  let text
  try { text = await readFile(path, "utf8") }
  catch (error) { if (error.code === "ENOENT") return null; throw error }
  const match = text.match(/^status:\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/m)
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? null
}

export async function readTaskFolders(root) {
  let entries
  try { entries = await readdir(join(root, "tasks"), { withFileTypes: true }) }
  catch (error) { if (error.code === "ENOENT") return []; throw error }
  const folders = await Promise.all(entries.filter((entry) => entry.isDirectory() && TASK_ID.test(entry.name)).map(async (entry) => {
    const dir = join(root, "tasks", entry.name)
    return {
      task_id: entry.name,
      status: await statusScalar(join(dir, "task.yaml")) || "working",
      tracker_status: await statusScalar(join(dir, "tracker.snapshot.yaml")),
      has_contract: await access(join(dir, "contract.md")).then(() => true, () => false),
    }
  }))
  return folders.sort((a, b) => a.task_id.localeCompare(b.task_id))
}

function profilesByAgent(events) {
  const profiles = new Map()
  for (const event of events) if (event.event_type === "agent_profile_recorded" && event.agent_name) profiles.set(event.agent_name, event.profile)
  return profiles
}

export async function readAgents(root, events, { env = getConfig().environment, herdr } = {}) {
  herdr ||= createHerdr({ env })
  const names = new Set(["claude-master", ...seatMasterNames()])
  const masterAgentName = getConfig({ env }).settings.masterAgentName
  if (masterAgentName) names.add(masterAgentName)
  try {
    const config = JSON.parse(await readFile(join(root, "config", "profiles.json"), "utf8"))
    for (const item of Object.values(config.profiles || {})) if (item.masterAgentName) names.add(item.masterAgentName)
  } catch {}
  const profiles = profilesByAgent(events)
  try {
    return (await herdr.list())
      .map((agent) => ({ name: agent.name || agent.agent_name, state: agentState(herdrAgentStatus(agent)) }))
      .filter((agent) => agent.name && !names.has(agent.name))
      .map((agent) => ({ ...agent, profile: profiles.get(agent.name) ?? null }))
  } catch { return [] }
}

const exists = (path) => stat(path).then(() => true, () => false)
const isDirectory = (path) => stat(path).then((info) => info.isDirectory(), () => false)

// stat only: which chore worktrees exist and whether each has node_modules.
export async function readWorktrees(root, chores) {
  const worktreesDir = resolve(root, "..", `${basename(root)}-worktrees`)
  const worktrees = []
  for (const chore of chores) {
    const dir = join(worktreesDir, chore.slug)
    if (!(await isDirectory(dir))) continue
    worktrees.push({ slug: chore.slug, has_node_modules: await exists(join(dir, "node_modules")) })
  }
  return { worktrees, mainHasNodeModules: await exists(join(root, "node_modules")) }
}

export function stateDirectory(env = getConfig().environment) {
  return getConfig({ env }).settings.stateDir
}

// Watcher liveness and the recent wake log, read-only.
export async function readWatcher(stateDir = stateDirectory()) {
  // The pid file holds pid, code version and start time on separate lines.
  let pid = null
  try { pid = parseWatcherPidRecord(await readFile(join(stateDir, "helper-wake.pid"), "utf8")).pid } catch {}
  let alive = false
  if (pid) { try { process.kill(pid, 0); alive = true } catch (error) { alive = error.code === "EPERM" } }
  let log = []
  try {
    log = (await readFile(join(stateDir, "helper-wake.log"), "utf8")).trim().split("\n").slice(-400)
      .map((line) => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
  } catch {}
  const lastCycle = [...log].reverse().find((line) => ["activity", "backoff", "watcher_started", "helper_prompted", "cpu_guard_skip"].includes(line.event))
  let pending = 0
  try { pending = Object.keys(JSON.parse(await readFile(join(stateDir, "helper-wake-router-state.json"), "utf8")).pending || {}).length } catch {}
  return { pid, alive, last_cycle_at: lastCycle?.timestamp || null, log, pending }
}

export async function loadLayerWorld(layer, { root, env = getConfig().environment, herdr, events } = {}) {
  const world = { now: new Date() }
  world.events = events || await readProgressEvents(join(root, "chores", "events.jsonl"))
  if (layer === "work") {
    world.taskFolders = await readTaskFolders(root)
    world.statusMap = await loadStatusMap(join(root, "config", "status-map.json"))
  } else {
    world.chores = await readChoreRecords(join(root, "chores", "wip"))
    world.agents = await readAgents(root, world.events, { env, herdr })
    Object.assign(world, await readWorktrees(root, world.chores))
  }
  return world
}
