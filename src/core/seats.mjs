import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { agentState } from "../agent-state.mjs"
import { readProgressEvents } from "../progress-board.mjs"
import { appendManagedEvent } from "./event-types.mjs"
import { acquireEventLogDecisionLock } from "./decision-writer.mjs"
import { isProtectedPane } from "./protected-pane.mjs"

export const DEFAULT_SEATS = Object.freeze({
  roles: Object.freeze({
    "work-manager": Object.freeze({ seats: 1, names: Object.freeze(["work-manager"]), legacy_names: Object.freeze(["opencode-master"]) }),
    "task-master": Object.freeze({ seats: 1, names: Object.freeze(["task-master"]), legacy_names: Object.freeze(["fable"]) }),
    chore: Object.freeze({ seats: 3 }),
    ask: Object.freeze({ seats: 1 }),
    task: Object.freeze({ seats: 3 }),
    "arch-reviewer": Object.freeze({
      seats: 1,
      names: Object.freeze(["arch-1"]),
      allowed_models: Object.freeze(["claude-fable-5-1", "claude-opus-5-5"]),
      profile: "claude-team",
    }),
  }),
})

const DEFAULT_CONFIG_PATH = new URL("../../config/seats.json", import.meta.url)
const ROLE_ORDER = ["work-manager", "task-master", "chore", "ask", "task", "arch-reviewer"]
const MASTER_NAMES = { "work-manager": "work-manager", "task-master": "task-master", "arch-reviewer": "arch-1" }
// Master roles keep their old agent names seated and woken until the user restarts those sessions.
const LEGACY_ROLES = ["work-manager", "task-master"]
const ARCH_ROLE = "arch-reviewer"
const AGENT_NAME = /^[A-Za-z0-9][\w.-]{0,63}$/

export function validate(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Invalid seats config: expected an object")
  }
  if (Object.keys(config).some((key) => key !== "roles") || !config.roles || typeof config.roles !== "object" || Array.isArray(config.roles)) {
    throw new Error("Invalid seats config: expected only a roles object")
  }
  const roles = config.roles
  const unknown = Object.keys(roles).filter((role) => !ROLE_ORDER.includes(role))
  if (unknown.length) throw new Error(`Invalid seats config: unknown roles: ${unknown.join(", ")}`)
  // The arch seat is optional: configs written before it existed have no architecture seat.
  for (const role of ROLE_ORDER) if (role !== ARCH_ROLE && !Object.hasOwn(roles, role)) throw new Error(`Invalid seats config: missing role ${role}`)

  const names = new Set()
  const normalized = {}
  for (const role of ROLE_ORDER) {
    if (role === ARCH_ROLE && !Object.hasOwn(roles, role)) continue
    const entry = roles[role]
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`Invalid seats config: ${role} must be an object`)
    if (Object.keys(entry).some((key) => !["seats", "names", "legacy_names", "allowed_models", "profile"].includes(key))) {
      throw new Error(`Invalid seats config: unknown field in ${role}`)
    }
    if (!Number.isInteger(entry.seats) || entry.seats < 1) throw new Error(`Invalid seats config: ${role}.seats must be an integer of at least 1`)
    const masterName = MASTER_NAMES[role]
    let roleNames
    if (masterName) {
      roleNames = entry.names
      if (entry.seats !== 1 || !Array.isArray(roleNames) || roleNames.length !== 1 || roleNames[0] !== masterName) {
        throw new Error(`Invalid seats config: ${role} is fixed to ${masterName}`)
      }
    } else if (entry.names !== undefined) {
      throw new Error(`Invalid seats config: ${role} uses numbered seat names`)
    }
    if (roleNames) {
      for (const name of roleNames) {
        if (!AGENT_NAME.test(name)) throw new Error(`Invalid seats config: invalid seat name ${String(name)}`)
        if (names.has(name)) throw new Error(`Invalid seats config: duplicate seat name ${name}`)
        names.add(name)
      }
    }
    let legacyNames
    if (entry.legacy_names !== undefined) {
      if (!LEGACY_ROLES.includes(role)) throw new Error(`Invalid seats config: ${role} takes no legacy_names`)
      if (!Array.isArray(entry.legacy_names) || !entry.legacy_names.length) throw new Error(`Invalid seats config: ${role}.legacy_names must be a non-empty list`)
      legacyNames = entry.legacy_names
      for (const name of legacyNames) {
        if (!AGENT_NAME.test(name)) throw new Error(`Invalid seats config: invalid legacy name ${String(name)}`)
        if (names.has(name)) throw new Error(`Invalid seats config: duplicate seat name ${name}`)
        names.add(name)
      }
    }
    if (role === ARCH_ROLE) {
      // The architecture seat runs only on the models the brief allows, on Claude Team.
      if (!Array.isArray(entry.allowed_models) || !entry.allowed_models.length
        || entry.allowed_models.some((model) => typeof model !== "string" || !/^[a-z0-9][a-z0-9._-]{0,119}$/i.test(model))
        || new Set(entry.allowed_models).size !== entry.allowed_models.length) {
        throw new Error("Invalid seats config: arch-reviewer.allowed_models must list at least one model")
      }
      if (entry.profile !== "claude-team") throw new Error("Invalid seats config: arch-reviewer.profile must be claude-team")
    } else if (entry.allowed_models !== undefined || entry.profile !== undefined) {
      throw new Error(`Invalid seats config: ${role} takes no model or profile rule`)
    }
    normalized[role] = Object.freeze({
      seats: entry.seats,
      ...(roleNames ? { names: Object.freeze([...roleNames]) } : {}),
      ...(legacyNames ? { legacy_names: Object.freeze([...legacyNames]) } : {}),
      ...(role === ARCH_ROLE ? { allowed_models: Object.freeze([...entry.allowed_models]), profile: entry.profile } : {}),
    })
  }
  return Object.freeze({ roles: Object.freeze(normalized) })
}

export async function loadSeats(configPath = DEFAULT_CONFIG_PATH) {
  let parsed
  try { parsed = JSON.parse(await readFile(configPath, "utf8")) }
  catch (error) {
    // A root without a seats file runs on the built-in seat counts.
    if (error.code === "ENOENT") return DEFAULT_SEATS
    throw new Error(`Could not load seats config: ${error.message}`)
  }
  return validate(parsed)
}

export function seatIds(role, seats = DEFAULT_SEATS) {
  const entry = seats?.roles?.[role]
  // The optional arch seat has no seats in a config that leaves it out.
  if (!entry && role === ARCH_ROLE) return []
  if (!entry) throw new Error(`Unknown seat role: ${role}`)
  return entry.names ? [...entry.names] : Array.from({ length: entry.seats }, (_, index) => `${role}-${index + 1}`)
}

/** Old agent names a master seat still answers to until its session is restarted. */
export function legacyNamesFor(role, seats = DEFAULT_SEATS) {
  return [...(seats?.roles?.[role]?.legacy_names || [])]
}

/** Every master agent name, current and legacy: work manager and task master. */
export function masterNames(seats = DEFAULT_SEATS) {
  return LEGACY_ROLES.flatMap((role) => [...seatIds(role, seats), ...legacyNamesFor(role, seats)])
}

/** The task master's seat name plus its legacy names. */
export function taskMasterNames(seats = DEFAULT_SEATS) {
  return [...seatIds("task-master", seats), ...legacyNamesFor("task-master", seats)]
}

export function parseSeat(id, seats = DEFAULT_SEATS) {
  if (typeof id !== "string") return null
  for (const role of ROLE_ORDER) {
    const seat = seatIds(role, seats).find((candidate) => candidate === id)
    if (seat) return { seat, role, number: seatIds(role, seats).indexOf(seat) + 1 }
  }
  return null
}

function herdrName(agent) {
  return agent?.name || agent?.agent_name || null
}

function herdrPane(agent) {
  return agent?.pane_id || agent?.paneId || null
}

function profileFor(events, name) {
  return [...events].reverse().find((event) => event.event_type === "agent_profile_recorded" && event.agent_name === name)?.profile || null
}

/** Return every configured seat, including empty seats and legacy seat-named agents. */
export function seatRoster(events = [], agents = [], seats = DEFAULT_SEATS) {
  const latest = new Map()
  for (const event of events) {
    if (!["seat_occupied", "seat_vacated"].includes(event.event_type) || !parseSeat(event.seat, seats)) continue
    latest.set(event.seat, event)
  }
  // Roles the config leaves out (the optional arch seat) have no seats.
  return ROLE_ORDER.filter((role) => seats?.roles?.[role]).flatMap((role) => seatIds(role, seats).map((seat) => {
    const event = latest.get(seat)
    let occupant = event?.event_type === "seat_occupied"
      ? {
        agent_name: event.agent_name,
        pane_id: event.pane_id,
        profile: event.profile,
        model: event.model,
      }
      : null
    if (!event) {
      const seatNames = [seat, ...legacyNamesFor(role, seats)]
      const legacySeatAgent = agents.find((agent) => seatNames.includes(herdrName(agent)))
      if (legacySeatAgent) {
        const name = herdrName(legacySeatAgent)
        occupant = {
          agent_name: name,
          pane_id: herdrPane(legacySeatAgent),
          profile: legacySeatAgent.profile || profileFor(events, name),
          model: legacySeatAgent.model || legacySeatAgent.model_id || null,
        }
      }
    }
    const agent = occupant
      ? agents.find((candidate) => occupant.pane_id
        ? herdrPane(candidate) === occupant.pane_id
        : herdrName(candidate) === occupant.agent_name)
      : null
    const alive = Boolean(agent)
    const state = alive ? agentState(agent.herdr_status || agent.agent_status || agent.status) : "unknown"
    return { seat, role, occupant, alive, state }
  }))
}

function eventPathFor(repoRoot, eventPath) {
  return eventPath || join(repoRoot, "chores", "events.jsonl")
}

function latestSeatEvent(events, seat) {
  return [...events].reverse().find((event) => event.seat === seat
    && ["seat_occupied", "seat_vacated"].includes(event.event_type)) || null
}

function seatEvent({ event_type, seat, agentName, paneId, profile, model, reason }) {
  return {
    event_type,
    seat,
    item_id: seat,
    work_id: seat,
    source_agent: seat,
    ...(event_type === "seat_occupied" ? {
      agent_name: agentName,
      pane_id: paneId,
      profile,
      model,
      summary: `Seat ${seat} occupied`,
    } : {
      reason,
      summary: `Seat ${seat} vacated (${reason})`,
    }),
  }
}

/** Claim a seat atomically with decisions and vacate a prior occupant whose pane is gone. */
// The model rule for a seat's role. Only the architecture seat has one.
export function allowedModelsFor(seat, seats = DEFAULT_SEATS) {
  const parsed = parseSeat(seat, seats)
  return parsed?.role === ARCH_ROLE ? [...seats.roles[ARCH_ROLE].allowed_models] : null
}

export async function claimSeat({
  repoRoot,
  seat,
  paneId,
  profile,
  model,
  eventPath: suppliedEventPath,
  seats: suppliedSeats,
  listAgents,
  now = new Date(),
} = {}) {
  const eventPath = eventPathFor(repoRoot, suppliedEventPath)
  const seats = suppliedSeats || await loadSeats(join(repoRoot, "config", "seats.json"))
  const parsedSeat = parseSeat(seat, seats)
  if (!parsedSeat) throw new Error(`unknown seat: ${seat}`)
  const allowedModels = allowedModelsFor(seat, seats)
  if (allowedModels && !allowedModels.includes(model)) throw new Error(`seat ${seat} accepts only ${allowedModels.join(", ")}`)
  if (parsedSeat.role === ARCH_ROLE && profile !== seats.roles[ARCH_ROLE].profile) {
    throw new Error(`seat ${seat} requires profile ${seats.roles[ARCH_ROLE].profile}`)
  }
  if (!paneId || isProtectedPane(paneId)) throw new Error("seat pane is missing or protected")
  if (!new Set(["opencode", "claude-team", "claude-enterprise"]).has(profile)) throw new Error("unsupported seat profile")
  if (typeof model !== "string" || !model.trim()) throw new Error("seat model is required")
  if (typeof listAgents !== "function") throw new Error("Herdr agent-list function is required")

  const release = await acquireEventLogDecisionLock(eventPath)
  if (!release) throw new Error("seat claim timed out waiting for the event lock")
  try {
    const events = await readProgressEvents(eventPath)
    const agents = await listAgents()
    const roster = seatRoster(events, agents, seats)
    const current = roster.find((entry) => entry.seat === seat)
    if (current?.occupant && current.alive) {
      if (current.occupant.pane_id !== paneId) throw new Error(`seat ${seat} is occupied by a live pane`)
      const last = latestSeatEvent(events, seat)
      if (last?.event_type === "seat_occupied") return { seat, ...current.occupant, occupied: true }
    }

    const agent = agents.find((candidate) => (candidate.pane_id || candidate.paneId) === paneId)
    if (!agent) throw new Error(`pane ${paneId} is not visible in Herdr`)
    const agentName = agent.name || agent.agent_name
    if (!agentName) throw new Error(`pane ${paneId} has no Herdr agent name`)
    const otherSeat = roster.find((entry) => entry.seat !== seat && entry.occupant?.pane_id === paneId && entry.alive)
    if (otherSeat) throw new Error(`pane ${paneId} already occupies seat ${otherSeat.seat}`)

    if (current?.occupant && !current.alive) {
      await appendManagedEvent(seatEvent({ event_type: "seat_vacated", seat, reason: "pane_gone" }), { eventPath, now })
    }
    await appendManagedEvent(seatEvent({
      event_type: "seat_occupied", seat, agentName, paneId,
      profile, model: model.trim(),
    }), { eventPath, now })
    return { seat, agent_name: agentName, pane_id: paneId, profile, model: model.trim(), occupied: true }
  } finally {
    await release()
  }
}

/** Vacate a seat under the event-log decision lock. */
export async function releaseSeat({
  repoRoot,
  seat,
  eventPath: suppliedEventPath,
  seats: suppliedSeats,
  reason = "released",
  now = new Date(),
} = {}) {
  const eventPath = eventPathFor(repoRoot, suppliedEventPath)
  const seats = suppliedSeats || await loadSeats(join(repoRoot, "config", "seats.json"))
  if (!parseSeat(seat, seats)) throw new Error(`unknown seat: ${seat}`)
  if (!new Set(["released", "pane_gone"]).has(reason)) throw new Error("invalid seat release reason")
  const release = await acquireEventLogDecisionLock(eventPath)
  if (!release) throw new Error("seat release timed out waiting for the event lock")
  try {
    const events = await readProgressEvents(eventPath)
    const current = latestSeatEvent(events, seat)
    if (current?.event_type !== "seat_occupied") return { seat, vacated: false }
    await appendManagedEvent(seatEvent({ event_type: "seat_vacated", seat, reason }), { eventPath, now })
    return { seat, vacated: true }
  } finally {
    await release()
  }
}
