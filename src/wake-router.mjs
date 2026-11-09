import { readFileSync } from "node:fs"
import { interactiveReady, wakeExcludedNames } from "./wake-eligibility.mjs"
import { roleOf } from "./core/roles.mjs"
import { DEFAULT_SEATS, legacyNamesFor, parseSeat, seatIds, seatRoster } from "./core/seats.mjs"
import { getConfig } from "./core/config.mjs"
import { isProtectedPane } from "./core/protected-pane.mjs"

const HELPER_KINDS = new Set(["opencode", "claude"])

// Masters are defined by the seat they hold, never by an agent name or an
// environment variable: whoever occupies a master-role seat is a master.
export const MASTER_ROLES = Object.freeze(["work-manager", "task-master"])

// Seat ids and current occupants of every master-role seat.
export function masterSeatNames(roster = [], seats = DEFAULT_SEATS) {
  const names = new Set()
  for (const role of MASTER_ROLES) for (const seat of [...seatIds(role, seats), ...legacyNamesFor(role, seats)]) names.add(seat)
  for (const entry of roster) {
    if (MASTER_ROLES.includes(entry.role) && entry.occupant?.agent_name) names.add(entry.occupant.agent_name)
  }
  return names
}

// The task master is the task-master seat, whoever sits in it.
export function taskMasterSeat(seats = DEFAULT_SEATS) {
  return seatIds("task-master", seats)[0] || null
}

export function isMasterRole(role) {
  return MASTER_ROLES.includes(role)
}

export const WAKE_PROMPT_INTERVAL_MS = 30_000
export const WAKE_PENDING_FRICTION_MS = 2 * 60_000
export const WAKE_PENDING_RECHECK_INTERVAL_MS = 30_000

function subscriptionMatches(candidate, event) {
  return candidate.event_type === event.event_type
    && (!candidate.status || candidate.status === event.status)
    && (!candidate.from_status || candidate.from_status === event.from_status)
    && (!candidate.waiting_on || roleOf(candidate.waiting_on) === roleOf(event.waiting_on))
    && (!candidate.state || candidate.state === event.state)
    && (!candidate.item_type || candidate.item_type === (event.item_type || event.work_type))
}

// A subscription with priority "max" (a queued task) is delivered before other
// pending wakes and is not held back by the per-agent prompt interval.
export function isMaxPriority(pair) {
  return pair?.priority === "max"
}

export function wakeTopic(event, subscriptions = []) {
  if (!event || typeof event !== "object") return null
  const subscription = subscriptions.find((candidate) => subscriptionMatches(candidate, event))
  return subscription ? subscription.topic : null
}

function agentName(agent) {
  return agent?.name || agent?.agent_name || ""
}

function agentKind(agent) {
  return agent?.agent || agent?.kind || ""
}

export function wakeAgentEligible(agent, {
  events = [],
  masterNames = [],
  env = getConfig().environment,
  requireIdle = false,
  allowExcludedName = false,
  // The wake is addressed to a master-role seat, so its occupant is the intended
  // recipient even though it is a master and may be on the exclusion list.
  wakeAsMaster = false,
} = {}) {
  const name = agentName(agent)
  const paneId = agent?.pane_id || agent?.paneId
  const kind = agentKind(agent)
  const status = agent?.agent_status || agent?.status
  const excludedNames = wakeExcludedNames(env)
  // Claude Team helpers are eligible too: chores carry no tracker content, and
  // helper-next keeps them inside the dashboard scope.
  if (!name || !HELPER_KINDS.has(kind)) return false
  if (excludedNames.has(name) && !(allowExcludedName || wakeAsMaster)) return false
  if (!wakeAsMaster && (masterNames.has?.(name) || masterNames.includes?.(name))) return false
  if (isProtectedPane(paneId)) return false
  if (requireIdle && (!(["idle", "done"].includes(status)) || !interactiveReady(agent))) return false
  return true
}

function agentForSeat(entry, agents) {
  if (!entry?.occupant || !entry.alive) return null
  const { pane_id: paneId, agent_name: name } = entry.occupant
  return agents.find((agent) => (paneId ? (agent.pane_id || agent.paneId) === paneId : agentName(agent) === name)) || null
}

function seatTarget(identity, targetAgent) {
  return targetAgent === identity ? { agent: identity } : { agent: identity, target_agent: targetAgent }
}

function eligibleSeatTarget(identity, { roles, roster, agents, events, masterNames, env, seats, allowExcludedName = false }) {
  const entry = parseSeat(identity, seats) && roster.find((candidate) => candidate.seat === identity && roles.includes(candidate.role))
  if (entry?.occupant) {
    const agent = agentForSeat(entry, agents)
    if (!agent) return null
    const profileAgent = { ...agent, profile: entry.occupant.profile || agent.profile }
    const wakeAsMaster = isMasterRole(entry.role)
    if (!wakeAgentEligible(profileAgent, { events, masterNames, env, allowExcludedName, wakeAsMaster })) return null
    return seatTarget(identity, entry.occupant.agent_name)
  }
  // An agent named by a seat id works unchanged, and so does a legacy helper
  // until it vacates. Both are keyed on their own name.
  if (parseSeat(identity, seats)) return null
  const agent = agents.find((candidate) => agentName(candidate) === identity)
  if (!agent || !wakeAgentEligible(agent, { events, masterNames, env, allowExcludedName })) return null
  return seatTarget(identity, agentName(agent))
}

export function wakeTargetsForEvent(event, {
  subscriptions = [],
  agents = [],
  events = [],
  owner = null,
  masterNames = [],
  env = getConfig().environment,
  seats = DEFAULT_SEATS,
  taskMasterName = "task-master",
  chores = [],
} = {}) {
  const topic = wakeTopic(event, subscriptions)
  if (!topic || !event.event_id) return []
  const subscription = subscriptions.find((candidate) => candidate.topic === topic && subscriptionMatches(candidate, event))
  if (!subscription) return []

  if (subscription.role === "reviewer") {
    const submitter = event.agent || event.source_agent || event.agent_name
    const roster = seatRoster(events, agents, seats)
    const targets = []
    // The submitter's seat is excluded, and so is whoever occupies it.
    const submitterOccupant = roster.find((entry) => entry.seat === submitter)?.occupant?.agent_name
    const submitters = new Set([submitter, submitterOccupant].filter(Boolean))
    // An architecture review wakes only the architecture seat, never the chore seats.
    if (chores.find((chore) => chore.slug === event.item_id)?.review_tier === "arch") {
      return roster.filter((entry) => entry.role === "arch-reviewer" && entry.occupant && entry.alive
        && !submitters.has(entry.seat) && !submitters.has(entry.occupant.agent_name))
        .flatMap((entry) => {
          const target = eligibleSeatTarget(entry.seat, { roles: ["arch-reviewer"], roster, agents, events, masterNames, env, seats })
          return target ? [{ event_id: event.event_id, ...target, topic }] : []
        })
    }
    const seatedHerdrNames = new Set(roster.filter((entry) => entry.role === "chore" && entry.occupant && entry.alive)
      .map((entry) => entry.occupant.agent_name))
    for (const entry of roster) {
      if (entry.role !== "chore" || !entry.occupant || !entry.alive
        || submitters.has(entry.seat) || submitters.has(entry.occupant.agent_name)) continue
      const target = eligibleSeatTarget(entry.seat, { roles: ["chore"], roster, agents, events, masterNames, env, seats })
      if (target) targets.push({ event_id: event.event_id, ...target, topic })
    }
    // Legacy helpers have no seat until they leave, but must finish existing work.
    for (const agent of agents) {
      const name = agentName(agent)
      if (!name || submitters.has(name) || seatedHerdrNames.has(name) || parseSeat(name, seats)) continue
      const target = eligibleSeatTarget(name, { roles: ["chore", "ask", "task"], roster, agents, events, masterNames, env, seats })
      if (target) targets.push({ event_id: event.event_id, ...target, topic })
    }
    return targets
  }

  if (subscription.role === "task-master") {
    // Route to the task-master seat; its occupant is found through the roster.
    const roster = seatRoster(events, agents, seats)
    const target = eligibleSeatTarget(taskMasterSeat(seats) || taskMasterName, {
      roles: ["task-master"], roster, agents, events, masterNames, env, seats,
    })
    return target ? [{ event_id: event.event_id, ...target, topic, ...(subscription.priority ? { priority: subscription.priority } : {}) }] : []
  }
  if (subscription.role === "arch") {
    // A promoted proposal wakes the architecture seat to write the design brief.
    const roster = seatRoster(events, agents, seats)
    const archSeat = roster.find((entry) => entry.role === "arch-reviewer")?.seat
    const target = archSeat ? eligibleSeatTarget(archSeat, { roles: ["arch-reviewer"], roster, agents, events, masterNames, env, seats }) : null
    return target ? [{ event_id: event.event_id, ...target, topic }] : []
  }
  const identity = subscription.role === "queue" ? event.assigned_agent : owner
  if (!identity) return []
  const roster = seatRoster(events, agents, seats)
  const workType = event.work_type || event.item_type
  // Untyped assignments carry no work type, so they match any seat role.
  const roles = subscription.role === "queue" && workType && workType !== "chore" ? [workType] : ["chore", "ask", "task"]
  const target = eligibleSeatTarget(identity, { roles, roster, agents, events, masterNames, env, seats })
  return target ? [{ event_id: event.event_id, ...target, topic }] : []
}

export function pendingWakePairs(pending, agentNameValue) {
  return Object.entries(pending || {})
    .filter(([, pair]) => pair.agent === agentNameValue)
    .map(([key, pair]) => ({ key, ...pair }))
    .sort((left, right) => Number(isMaxPriority(right)) - Number(isMaxPriority(left))
      || left.created_at - right.created_at || left.event_id.localeCompare(right.event_id))
}

// Every briefing the router can point a wake at. Each one lives in
// config/briefings/<topic>.md; a test fails when one is missing.
export const WAKE_BRIEFING_TOPICS = Object.freeze([
  "review", "re_review", "merge", "rework", "resume", "start", "queue_changed", "task-master", "arch_brief",
])

const BRIEFINGS_DIR = new URL("../config/briefings/", import.meta.url)

// The briefing for a wake pair. A chore status maps to the helper-next action it
// leads to, so the helper boots with the rules for its situation.
export function briefingTopicFor(pair) {
  if (pair.topic === "task-master" || pair.topic === "queue_changed") return pair.topic
  if (pair.topic === "proposal_promoted") return "arch_brief"
  if (pair.topic === "work_assigned") return "start"
  if (pair.topic !== "chore_status_changed") return null
  const { status, from_status: from } = pair.event || {}
  if (status === "needs_review") return from === "changes_requested" ? "re_review" : "review"
  if (status === "changes_requested") return "rework"
  if (status === "reviewed") return "merge"
  if (status === "queued") return "start"
  if (status === "in_progress") return "resume"
  return null
}

// The first three bullet lines of a briefing, which go into the wake itself.
export function briefingBullets(topic) {
  const text = readFileSync(new URL(`${topic}.md`, BRIEFINGS_DIR), "utf8")
  return text.split("\n").filter((line) => line.startsWith("- ")).slice(0, 3)
}

export function wakePrompt(pairs, repoRoot, agent) {
  if (pairs.length && pairs.every((pair) => pair.topic === "task-master")) {
    return pairs.map((pair) => taskMasterMessage(pair.event)).filter(Boolean).join("\n")
  }
  const triggers = pairs.map((pair) => `event=${pair.event_id} topic=${pair.topic}`).join(", ")
  const topic = pairs.length ? briefingTopicFor(pairs[0]) : null
  if (!topic) return `[wake] ${triggers}\nRun node ${repoRoot}/scripts/helper-next.mjs ${agent} and follow its action.`
  return [
    `[wake] ${triggers}`,
    ...briefingBullets(topic),
    `Read ${repoRoot}/config/briefings/${topic}.md`,
    `Run node ${repoRoot}/scripts/helper-next.mjs ${agent} and follow its action.`,
  ].join("\n")
}

function messagePart(value, fallback = "unknown") {
  const text = String(value ?? "").replace(/[\r\n\t]+/g, " ").trim()
  return (text || fallback).slice(0, 180)
}

export function taskMasterMessage(event) {
  if (!event || typeof event !== "object") return ""
  const type = messagePart(event.event_type)
  const slug = messagePart(event.item_id || event.work_id || event.task_id || event.proposal_id)
  // A queued task: id and contract path only. The work manager's summary may carry
  // tracker text, and the task master runs on Claude Team.
  if ((event.item_type || event.work_type) === "task" && event.status === "queued") {
    return `[task-master] TASK QUEUED ${slug} (max priority): dispatch a task helper with tasks/${slug}/contract.md`
  }
  const agent = messagePart(event.agent || event.source_agent || event.agent_name)
  const reason = messagePart(event.reason || event.finding || event.summary || event.title || event.proposed_answer, "No reason provided")
  return `[task-master] ${type} ${slug} by ${agent}: ${reason}`
}

export function idleActionEvent(events, agentNameValue, action) {
  if (!action?.slug || !["start", "resume", "rework"].includes(action.action)) return null
  if (action.action === "resume" && action.waiting_on) return null
  const related = events.filter((event) => event.item_type === "chore"
    && event.item_id === action.slug && event.event_id)
  if (action.action === "start") {
    const assigned = [...events].reverse().find((event) => event.event_type === "work_assigned"
      && (event.work_type || event.item_type) === "chore"
      && String(event.work_id || event.item_id) === action.slug
      && event.assigned_agent === agentNameValue)
    if (assigned) return assigned
    // An explicit assignment to another seat keeps this seat out.
    const assignedElsewhere = events.some((event) => event.event_type === "work_assigned"
      && (event.work_type || event.item_type) === "chore"
      && String(event.work_id || event.item_id) === action.slug)
    if (assignedElsewhere) return null
    // A queued chore is the pull signal. Chore records created by the setup script have no status event yet,
    // so the source is a stable id per chore: each queued chore wakes an idle seat once.
    const latest = [...related].reverse().find((event) => event.event_type === "chore_status_changed")
    return latest || { event_id: `queued:${action.slug}`, item_type: "chore", item_id: action.slug, work_type: "chore", work_id: action.slug }
  }
  const expected = action.action === "rework" ? "changes_requested" : "in_progress"
  return [...related].reverse().find((event) => event.event_type === "chore_status_changed"
    && event.status === expected) || null
}

export function wakePairKey(eventId, agent) {
  return `${eventId}\u0000${agent}`
}

export function routerDeliveredForAction(routerState, events, agentNameValue, action) {
  const expectedStatus = {
    review: "needs_review",
    re_review: "needs_review",
    rework: "changes_requested",
    merge: "reviewed",
  }[action.action]
  const relevant = events.filter((event) => {
    if (event.item_type !== "chore" || event.item_id !== action.slug || !event.event_id) return false
    if (expectedStatus) return event.event_type === "chore_status_changed" && event.status === expectedStatus
    if (action.action === "start" || action.action === "resume") {
      return (event.event_type === "work_assigned" && event.assigned_agent === agentNameValue)
        || (event.event_type === "chore_status_changed" && ["queued", "in_progress"].includes(event.status))
    }
    return false
  })
  const trigger = relevant.at(-1)
  return Boolean(trigger && routerState.delivered[wakePairKey(trigger.event_id, agentNameValue)])
}
