import { join } from "node:path"
import { hasCurrentConfirmation } from "../../seat-profile.mjs"
import { routerDeliveredForAction } from "../../wake-router.mjs"
import { interactiveReady } from "../../wake-eligibility.mjs"
import { ACTIONS, HELPER_KINDS, HELPER_WAKE_COOLDOWN_MS } from "../constants.mjs"

function validAction(value) {
  return value && ACTIONS.has(value.action) && typeof value.slug === "string" && value.slug
}

// Pure: decides which helper seats to prompt this cycle. Prompts are planned in order, and
// each planned prompt's cooldown keys are set on `state`, so a later agent sees them the way
// the old loop did. The cycle rolls the keys back for any prompt that fails to send.
export function planHelperWakes({
  agents, roster, masters, excluded, chores, events, nextAction, routerState, state, now, root, maxParallel,
  protectedPaneId,
}) {
  const prompts = []
  let skipped = 0
  for (const agent of agents) {
    const name = agent.name || agent.agent_name
    const paneId = agent.pane_id || agent.paneId
    const kind = agent.agent || agent.kind
    const status = agent.agent_status || agent.status || "unknown"
    const seatEntry = roster.find((entry) => entry.occupant?.pane_id === paneId && entry.alive)
    if (seatEntry && !["chore", "ask", "task"].includes(seatEntry.role)) {
      skipped += 1
      continue
    }
    const identity = seatEntry?.seat || name
    const identityExcluded = excluded.has(name) || excluded.has(identity)
    if (!name || !HELPER_KINDS.has(kind) || !["idle", "done"].includes(status)
      || !interactiveReady(agent) || (protectedPaneId && paneId === protectedPaneId) || masters.has(name) || masters.has(identity) || identityExcluded) {
      skipped += 1
      continue
    }
    // A Claude seat is woken only with a current profile confirmation for its pane.
    if (kind === "claude" && seatEntry && !hasCurrentConfirmation(events, seatEntry.seat, { paneId })) {
      skipped += 1
      continue
    }

    const action = nextAction({ agentName: identity, chores, events, repoRoot: root, maxParallel })
    if (!validAction(action)) {
      skipped += 1
      continue
    }
    if (routerState && routerDeliveredForAction(routerState, events, identity, action)) {
      skipped += 1
      continue
    }

    const actionKey = `${identity}:${action.slug}:${action.action}`
    const sharedActionKey = `${action.slug}:${action.action}`
    const lastPrompt = Number(state.prompts[actionKey] || 0)
    const lastActionPrompt = Number(state.actions[sharedActionKey] || 0)
    if ((lastPrompt && now - lastPrompt < HELPER_WAKE_COOLDOWN_MS)
      || (lastActionPrompt && now - lastActionPrompt < HELPER_WAKE_COOLDOWN_MS)) {
      skipped += 1
      continue
    }
    state.prompts[actionKey] = now
    state.actions[sharedActionKey] = now
    prompts.push({
      identity,
      herdrAgent: name,
      slug: action.slug,
      actionName: action.action,
      actionKey,
      sharedActionKey,
      message: `Run node ${join(root, "scripts", "helper-next.mjs")} ${identity} and follow its action.`,
    })
  }
  return { prompts, skipped }
}
