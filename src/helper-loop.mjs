import { execFile } from "node:child_process"
import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { buildChoreViews, choreViewFor } from "./core/chore-view.mjs"
import { choreSubmitter } from "./chore-status.mjs"
import { filesWithConflictMarkers } from "./chore-worktrees.mjs"
import { unmetDependencies } from "./core/chore-record.mjs"
import { CHORE_GROUPS } from "./core/chore-states.mjs"
import { orderChores, readChoreRecords, readProgressEvents } from "./progress-board.mjs"
import { reviewTestFiles } from "./review-test-scope.mjs"
import { poolOf } from "./agent-names.mjs"
import { DEFAULT_SEATS, loadSeats, parseSeat, seatIds } from "./core/seats.mjs"
import { getConfig } from "./core/config.mjs"

const execFileAsync = promisify(execFile)
const AGENT_NAME = /^[A-Za-z0-9][\w.-]{0,63}$/
const PARALLEL_CAP_STATUSES = new Set(CHORE_GROUPS.parallelCap)
const OWNED_STATUSES = new Set(CHORE_GROUPS.owned)

export function validateAgentName(agentName) {
  if (!AGENT_NAME.test(String(agentName || ""))) throw new Error("invalid agent name")
  return agentName
}

export function maxParallelChores(value = getConfig().settings.maxParallelChores, seats = DEFAULT_SEATS) {
  const parsed = Number.parseInt(value ?? "3", 10)
  const cap = seatIds("chore", seats).length
  return Number.isInteger(parsed) && parsed >= 1 ? Math.min(parsed, cap) : cap
}

// The agent working a chore: the latest agent that claimed or submitted it, or
// the agent the task master assigned it to. A reviewer sending work back does
// not take it over.
// A block set by the merge queue or by a reviewer (from reviewed) is not a claim either.
export function choreOwner(events, slug) {
  return choreViewFor(buildChoreViews(events), slug).owner
}

export function recordedAgentProfile(events = [], agentName) {
  const seatEvent = [...events].reverse().find((event) =>
    ["seat_occupied", "seat_vacated"].includes(event.event_type) && event.seat === agentName)
  if (seatEvent) return seatEvent.event_type === "seat_occupied" ? seatEvent.profile || null : null
  const record = [...events].reverse().find((event) =>
    ["helper_started", "agent_profile_recorded"].includes(event.event_type)
    && event.agent_name === agentName)
  return typeof record?.profile === "string" ? record.profile : null
}

function scriptCommand(repoRoot, script, ...args) {
  const quote = (value) => /^[\w./:@=-]+$/.test(value) ? value : `'${String(value).replace(/'/g, "'\\''")}'`
  return ["node", join(repoRoot, "scripts", script), ...args].map(quote).join(" ")
}

function shellQuote(value) {
  return /^[\w./:@=-]+$/.test(value) ? value : `'${String(value).replace(/'/g, "'\\''")}'`
}

async function reviewCheckCommand(review) {
  const fullSuite = `cd ${shellQuote(review.worktree)} && npm run check && npm test`
  try {
    const diffArgs = ["diff", "--name-only", ...(review.branch ? [`main...${review.branch}`] : ["HEAD"])]
    const { stdout } = await execFileAsync("git", diffArgs, { cwd: review.worktree, encoding: "utf8" })
    const changedFiles = stdout.split(/\r?\n/).filter(Boolean)
    const testPaths = (await readdir(join(review.worktree, "tests")))
      .filter((name) => name.endsWith(".test.mjs"))
    const testSources = Object.fromEntries(await Promise.all(testPaths.map(async (name) => {
      const path = `tests/${name}`
      return [path, await readFile(join(review.worktree, path), "utf8")]
    })))
    const tests = reviewTestFiles(changedFiles, testSources)
    if (!tests?.length) return fullSuite
    return `cd ${shellQuote(review.worktree)} && npm run check && node --test ${tests.map(shellQuote).join(" ")}`
  } catch {
    return fullSuite
  }
}

// Decide the next helper step without side effects. Order: review someone
// else's submission, rework own returned work, resume own work, start the
// oldest queued chore, otherwise idle. Chores in
// changes_requested do not use a parallel slot.
// The action plus the helper policy of the chore it names, so the helper reads
// the task master's rules in the output instead of in a prompt.
export function nextHelperAction(args) {
  const action = chooseHelperAction(args)
  const chore = action.slug && (args.chores || []).find((candidate) => candidate.slug === action.slug)
  if (!chore) return action
  // profile and model are launch defaults; any seat may take any chore.
  return {
    ...action,
    review_policy: chore.review_policy,
    addendum: chore.addendum,
  }
}

function chooseHelperAction({ agentName, chores = [], events = [], repoRoot, seats = DEFAULT_SEATS, maxParallel, reviewerOnly = false, unresolved = {} }) {
  validateAgentName(agentName)
  const views = buildChoreViews(events)
  const parallelCap = maxParallel ?? maxParallelChores(undefined, seats)
  const seat = parseSeat(agentName, seats)
  const choreIdentity = !seat || ["chore", "ask", "task"].includes(seat.role)
  // A Claude Team helper reviews, merges and pulls chores inside the dashboard
  // scope only: those carry no tracker or customer content.
  // Anything outside that scope stays with OpenCode or Enterprise helpers.
  const teamProfile = recordedAgentProfile(events, agentName) === "claude-team"
  // The architecture seat reviews and merges arch chores only; chore seats never see them.
  const isArchSeat = seat?.role === "arch-reviewer"
  const canReview = choreIdentity || isArchSeat
  const reviewable = (chore) => (chore.review_tier === "arch") === isArchSeat
  const inScope = (chore) => !teamProfile || (chore.scope || "qa-dashboard") === "qa-dashboard"
  const ordered = orderChores(chores, events).filter(inScope)
  const status = (statusName) => ordered.filter((chore) => chore.status === statusName)

  // Someone else's submission. A chore this agent already reviewed once comes
  // first, so round 2 goes to the same reviewer when it is available.
  const review = (canReview ? status("needs_review").filter(reviewable) : [])
    .filter((chore) => choreViewFor(views, chore.slug).submitter !== agentName)
    .sort((left, right) => Number(choreViewFor(views, right.slug).reviewer === agentName) - Number(choreViewFor(views, left.slug).reviewer === agentName))[0]
  if (review) {
    const round = choreViewFor(views, review.slug).round
    return {
      action: round ? "re_review" : "review",
      item_type: "chore",
      slug: review.slug,
      worktree: review.worktree,
      branch: review.branch || null,
      submitted_by: choreViewFor(views, review.slug).submitter,
      round: round + 1,
      ...(round ? { previous_reviewer: choreViewFor(views, review.slug).reviewer, previous_reason: choreViewFor(views, review.slug).reason } : {}),
      commands: {
        diff: review.worktree_mode === "branch" && review.branch
          ? `git diff main...${shellQuote(review.branch)}`
          : review.worktree ? `cd ${shellQuote(review.worktree)} && git diff` : null,
        check: review.worktree ? `cd ${shellQuote(review.worktree)} && npm run check && npm test` : null,
        pass: scriptCommand(repoRoot, "set-chore-status.mjs", review.slug, "reviewed", "--agent", agentName),
        fail: scriptCommand(repoRoot, "set-chore-status.mjs", review.slug, "changes_requested", "--agent", agentName, "--reason", "<short reason>"),
      },
    }
  }
  // A reviewed chore whose merge with main left conflict markers: a helper resolves them, then runs
  // helper-next again, which hands the chore to the merge queue.
  const resolving = (canReview ? status("reviewed").filter(reviewable) : [])
    .find((chore) => chore.rebase_conflicts && choreSubmitter(events, chore.slug) !== agentName)
  if (resolving) {
    const pending = unresolved[resolving.slug] || []
    if (pending.length) {
      return {
        action: "rebase_resolve",
        item_type: "chore",
        slug: resolving.slug,
        worktree: resolving.worktree,
        submitted_by: choreSubmitter(events, resolving.slug),
        conflicted: pending,
        commands: {
          check: `cd ${shellQuote(resolving.worktree)} && npm run check && npm test`,
          next: scriptCommand(repoRoot, "helper-next.mjs", agentName),
        },
      }
    }
    return {
      action: "merge",
      item_type: "chore",
      slug: resolving.slug,
      submitted_by: choreSubmitter(events, resolving.slug),
      commands: { merge: scriptCommand(repoRoot, "merge-queue.mjs", resolving.slug, "--agent", agentName) },
    }
  }
  // --reviewer: only reviews and merges are offered. Nothing starts, resumes or claims.
  if (reviewerOnly) return { action: "idle", reason: "no reviews waiting" }

  const owned = ordered.filter((chore) => OWNED_STATUSES.has(chore.status) && choreViewFor(views, chore.slug).owner === agentName)
  // A reviewer asked for changes: rework in the same worktree, then resubmit.
  const rework = owned.find((chore) => chore.status === "changes_requested")
  if (rework) {
    return {
      action: "rework",
      item_type: "chore",
      slug: rework.slug,
      worktree: rework.worktree,
      worktree_mode: rework.worktree_mode || "baseline",
      branch: rework.branch || null,
      round: choreViewFor(views, rework.slug).round,
      reviewer: choreViewFor(views, rework.slug).reviewer,
      reason: choreViewFor(views, rework.slug).reason,
      commands: {
        commit: scriptCommand(repoRoot, "commit-chore.mjs", rework.slug, "--agent", agentName),
        submit: scriptCommand(repoRoot, "set-chore-status.mjs", rework.slug, "needs_review", "--agent", agentName),
      },
    }
  }
  const resume = owned.find((chore) => chore.status === "in_progress")
  if (resume) {
    return {
      action: "resume",
      item_type: "chore",
      slug: resume.slug,
      worktree: resume.worktree,
      worktree_mode: resume.worktree_mode || "baseline",
      branch: resume.branch || null,
      commands: {
        commit: scriptCommand(repoRoot, "commit-chore.mjs", resume.slug, "--agent", agentName),
        submit: scriptCommand(repoRoot, "set-chore-status.mjs", resume.slug, "needs_review", "--agent", agentName),
      },
    }
  }
  const blockedWithWorktree = owned.find((chore) => chore.status === "blocked" && chore.worktree)
  if (blockedWithWorktree) {
    return {
      action: "resume",
      item_type: "chore",
      slug: blockedWithWorktree.slug,
      worktree: blockedWithWorktree.worktree,
      worktree_mode: blockedWithWorktree.worktree_mode || "baseline",
      branch: blockedWithWorktree.branch || null,
      waiting_on: blockedWithWorktree.waiting_on,
      commands: {
        resume: scriptCommand(repoRoot, "set-chore-status.mjs", blockedWithWorktree.slug, "in_progress", "--agent", agentName),
        commit: scriptCommand(repoRoot, "commit-chore.mjs", blockedWithWorktree.slug, "--agent", agentName),
        submit: scriptCommand(repoRoot, "set-chore-status.mjs", blockedWithWorktree.slug, "needs_review", "--agent", agentName),
      },
    }
  }
  const waiting = owned.find((chore) => ["assigned", "blocked", "review"].includes(chore.status))
  if (waiting) return { action: "idle", reason: `waiting on own chore ${waiting.slug} (${waiting.status})` }

  // The seat count caps chores in progress: a fourth chore occupant never starts.
  const activeChores = status("in_progress").length
  // A chore assigned to this agent comes before the head of the queue.
  const assignedToMe = (chore) => {
    const assignment = [...events].reverse().find((event) =>
      event.event_type === "work_assigned"
      && (event.work_type || event.item_type) === "chore"
      && String(event.work_id || event.item_id) === chore.slug)
    return assignment?.assigned_agent === agentName
  }
  // A queued chore waits while a dependency is open. It keeps its place in the queue.
  const ready = status("queued").filter((chore) => unmetDependencies(chore, chores).length === 0)
  // A chore assigned to another agent is reserved for it.
  const assignedToOther = (chore) => {
    const assignment = [...events].reverse().find((event) =>
      event.event_type === "work_assigned"
      && (event.work_type || event.item_type) === "chore"
      && String(event.work_id || event.item_id) === chore.slug)
    return Boolean(assignment?.assigned_agent) && assignment.assigned_agent !== agentName
  }
  const queued = choreIdentity && activeChores < parallelCap
    ? ready.find(assignedToMe)
      || (canReview ? ready.find((chore) => !assignedToOther(chore)) : null)
    : null
  if (queued) {
    return {
      action: "start",
      item_type: "chore",
      slug: queued.slug,
      commands: {
        claim: scriptCommand(repoRoot, "set-chore-status.mjs", queued.slug, "in_progress", "--agent", agentName, "--expect", "queued"),
        worktree: scriptCommand(repoRoot, "create-chore-worktree.mjs", queued.slug),
        commit: scriptCommand(repoRoot, "commit-chore.mjs", queued.slug, "--agent", agentName),
        submit: scriptCommand(repoRoot, "set-chore-status.mjs", queued.slug, "needs_review", "--agent", agentName),
      },
    }
  }
  const waitingOn = [...new Set(status("queued").flatMap((chore) => unmetDependencies(chore, chores)))]
  if (waitingOn.length) return { action: "idle", reason: `waiting on dependencies: ${waitingOn.join(", ")}` }
  return { action: "idle", reason: "nothing to do" }
}

export async function readNextHelperAction({ repoRoot, agentName, maxParallel, reviewerOnly = false }) {
  const [chores, events, seats] = await Promise.all([
    readChoreRecords(join(repoRoot, "chores", "wip")),
    readProgressEvents(join(repoRoot, "chores", "events.jsonl")),
    loadSeats(join(repoRoot, "config", "seats.json")),
  ])
  // Chores whose merge with main left markers, by slug: the files that still hold them.
  const unresolved = Object.fromEntries(await Promise.all(chores
    .filter((chore) => chore.rebase_conflicts && chore.worktree)
    .map(async (chore) => [chore.slug, await filesWithConflictMarkers(chore.worktree, chore.rebase_conflicts.split(","))])))
  const action = nextHelperAction({ agentName, chores, events, repoRoot, maxParallel, seats, reviewerOnly, unresolved })
  if (["review", "re_review"].includes(action.action) && action.worktree) {
    const chore = chores.find((item) => item.slug === action.slug)
    const check = await reviewCheckCommand({ ...action, worktree_mode: chore?.worktree_mode })
    return { ...action, commands: { ...action.commands, check } }
  }
  return action
}
