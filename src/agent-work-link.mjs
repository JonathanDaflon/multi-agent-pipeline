import { join } from "node:path"
import { openWorkAssignments, readChoreRecords, readProgressEvents } from "./progress-board.mjs"
import { appendProgressEvent } from "./progress-events.mjs"

const USAGE = "Usage: link-agent-work.mjs <agent-name-or-pane> <chore|ask|task> <work-id> [--title text]"

export function parseLinkAgentWorkArgs(args) {
  const [target, workType, workId, ...rest] = args
  let title = null
  while (rest.length) {
    const flag = rest.shift()
    if (flag !== "--title" || !rest.length || title) throw new Error(USAGE)
    title = rest.shift()
  }
  if (!target || !["chore", "ask", "task"].includes(workType) || !workId?.trim()) throw new Error(USAGE)
  return { target, workType, workId: workId.trim(), title }
}

export async function linkAgentWork({
  repoRoot,
  eventPath = join(repoRoot, "chores", "events.jsonl"),
  target,
  workType,
  workId,
  title = null,
  herdr,
  readEvents = readProgressEvents,
  readChores = readChoreRecords,
  appendEvent = appendProgressEvent,
} = {}) {
  if (!target || !["chore", "ask", "task"].includes(workType) || !String(workId || "").trim()) throw new Error(USAGE)
  const [agents, events, chores] = await Promise.all([
    herdr.list(),
    readEvents(eventPath),
    readChores(join(repoRoot, "chores", "wip")),
  ])
  const matches = agents.filter((agent) => agent.name === target || agent.pane_id === target || agent.paneId === target)
  if (matches.length !== 1) throw new Error(matches.length ? "agent target is ambiguous" : "agent target is not visible in Herdr")
  const agent = matches[0]
  const pane = agent.pane_id || agent.paneId
  if (!pane) throw new Error("visible agent is missing its pane id")
  const name = agent.name || agent.agent_name || `pane:${pane}`

  const open = openWorkAssignments(events, chores)
  const targetKey = `${workType}:${workId}`
  const existingWork = open.find((work) => work.key === targetKey)
  if (existingWork) {
    if (existingWork.assigned_agent === name) {
      return { linked: false, existing: true, agent: name, pane, work_type: workType, work_id: workId, event_id: existingWork.event?.event_id || null }
    }
    throw new Error(`work is already linked to ${existingWork.assigned_agent || "another agent"}`)
  }
  const otherWork = open.find((work) => work.assigned_agent === name)
  if (otherWork) throw new Error(`agent already has open linked work: ${otherWork.work_type} ${otherWork.work_id}`)

  const runtime = agent.agent || agent.kind || "existing"
  const agentStatus = agent.agent_status || agent.status || "unknown"
  const event = {
    event_type: "work_assigned",
    item_type: workType,
    item_id: workId,
    work_type: workType,
    work_id: workId,
    source_agent: "task-master",
    assigned_agent: name,
    agent_name: name,
    pane_id: pane,
    profile: runtime,
    model: agent.model || agent.model_id || "not-reported",
    status: ["working", "blocked"].includes(agentStatus) ? "in_progress" : "assigned",
    source: "agent-work-link",
    title,
    summary: `Linked existing agent to ${workType} ${workId}`,
    task_contract: "Link existing agent work. Do not update source systems.",
    worker_briefing_path: ".claude/skills/chore/agents/worker.md",
    chore_folder_path: "chores/wip/agent-work-labels",
  }
  const appended = await appendEvent(event, { eventPath })
  return { linked: true, agent: name, pane, work_type: workType, work_id: workId, event: appended }
}
