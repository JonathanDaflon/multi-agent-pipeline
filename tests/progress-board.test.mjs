import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { buildProgressPayload, parseChoreRecord, readProgressBoard, readProgressEvents, readTaskFolderStage } from "../src/progress-board.mjs"
import { appendProgressEvent } from "../src/progress-events.mjs"
import { progressItemPresentation, progressMetaMarkup } from "../src/progress-view.mjs"
import { writeFakeHerdrBinary } from "../src/herdr/fake-herdr.mjs"

const repoRoot = new URL("..", import.meta.url).pathname

async function withTempRoot(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-progress-test-"))
  try { await run(root) }
  finally { await rm(root, { recursive: true, force: true }) }
}

test("progress card combines synthetic tasks, asks, chores, and progress events", () => {
  const chore = parseChoreRecord(`kind: chore
created_at: "2026-10-27T01:00:00Z"
status: queued
blocked:
  waiting_on: null
request: >-
  Synthetic chore title. More detail stays in the request.
owner: Synthetic owner
profile: opencode
model: openai/gpt-6-luna
worktree: "/synthetic/qa-dashboard-worktrees/synthetic-chore"
`, "synthetic-chore")
  const payload = buildProgressPayload({
    generatedAt: "2026-10-27T02:00:00Z",
    workday: {
      pull_requests: [{ title: "Must not appear" }],
    },
    chores: [chore],
    events: [
      {
        event_type: "ask",
        item_type: "ask",
        item_id: "ask-1",
        source: "Local ask",
        title: "Synthetic ask",
        status: "open",
        owner: "Synthetic owner",
        updated_at: "2026-10-27T01:40:00Z",
      },
      {
        event_type: "progress",
        item_type: "task",
        item_id: "task-1",
        progress: "Half complete",
        agent: "test-worker",
        occurred_at: "2026-10-27T01:45:00Z",
      },
      {
        event_type: "work_assigned",
        item_type: "task",
        work_type: "task",
        work_id: "task-1",
        item_id: "task-1",
        source: "@task",
        assigned_agent: "test-worker",
        owner: "Synthetic owner",
        status: "in_progress",
      },
      {
        event_type: "queue_reordered",
        item_type: "chore",
        item_id: "queue",
        queue_order: ["synthetic-chore"],
        occurred_at: "2026-10-27T01:50:00Z",
      },
    ],
  })

  assert.deepEqual(payload.items.map((item) => item.type), ["task", "ask", "chore"])
  assert.equal(payload.items[0].progress, "Half complete")
  assert.equal(payload.items[0].agent, "test-worker")
  assert.equal(payload.items[0].owner, "Synthetic owner")
  assert.equal(payload.items[0].owner.includes("@"), false)
  assert.equal(payload.items[1].title, "Synthetic ask")
  assert.equal(payload.items[2].status, "queued")
  assert.equal(payload.items[2].worktree, "/synthetic/qa-dashboard-worktrees/synthetic-chore")
  assert.equal(payload.items.some((item) => item.title === "Must not appear"), false)
  assert.equal(payload.events.length, 4)
  assert.equal(payload.events[0].event_type, "ask")
})

test("one-time priority override sorts first until assigned; drag order then controls queue", () => {
  const chores = [
    { slug: "older", title: "Older", owner: "Synthetic owner", status: "queued", created_at: "2026-10-26T00:00:00Z" },
    { slug: "named-override", title: "User first", owner: "Synthetic owner", status: "queued", created_at: "2026-10-27T00:00:00Z", priority_override: "explicit" },
  ]
  const prioritized = buildProgressPayload({ chores })
  assert.deepEqual(prioritized.items.map((item) => item.id), ["chore:named-override", "chore:older"])
  assert.equal(prioritized.items[0].priority_override, true)

  const consumed = buildProgressPayload({ chores, events: [{
    event_type: "chore_status_changed",
    item_type: "chore",
    item_id: "named-override",
    from_status: "queued",
    status: "assigned",
  }] })
  assert.deepEqual(consumed.items.map((item) => item.id), ["chore:older", "chore:named-override"])

  const dragged = buildProgressPayload({ chores, events: [{
    event_type: "queue_reordered",
    item_type: "chore",
    item_id: "queue",
    queue_order: ["older", "named-override"],
  }] })
  assert.deepEqual(dragged.items.map((item) => item.id), ["chore:older", "chore:named-override"])
})

test("chore record status stays authoritative over stale status events", () => {
  const payload = buildProgressPayload({
    chores: [{ slug: "record-status", title: "Record status", status: "queued" }],
    events: [{
      event_type: "chore_status_changed",
      item_type: "chore",
      item_id: "record-status",
      status: "in_progress",
      updated_at: "2026-10-27T02:00:00Z",
    }],
  })

  assert.equal(payload.items[0].status, "queued")
})

test("task stages show merge_ready as done; legacy work_completed stays open until proper acknowledgement", () => {
  const base = {
    events: [
      { event_type: "work_assigned", item_type: "task", work_type: "task", item_id: "assigned", work_id: "assigned", source: "@task", assigned_agent: "worker-a", status: "in_progress" },
      { event_type: "work_assigned", item_type: "task", work_type: "task", item_id: "done-task", work_id: "done-task", source: "@task", assigned_agent: "worker-b", status: "in_progress" },
      { event_type: "progress", item_type: "task", work_type: "task", item_id: "done-task", work_id: "done-task", source_agent: "worker-b", status: "merge_ready", summary: "Ready to merge" },
      { event_type: "work_assigned", item_type: "task", work_type: "task", item_id: "event-done", work_id: "event-done", source: "@task", assigned_agent: "worker-c", status: "in_progress" },
      { event_type: "work_assigned", item_type: "task", work_type: "task", item_id: "stage-task", work_id: "stage-task", source: "@task", assigned_agent: "worker-d", status: "in_progress" },
      { event_type: "progress", item_type: "task", work_type: "task", item_id: "stage-task", work_id: "stage-task", source_agent: "worker-d", status: "merge_ready", summary: "Ready to merge" },
      { event_type: "ask", item_type: "ask", item_id: "assigned-ask", title: "Assigned ask", owner: "Synthetic user" },
      { event_type: "ask", item_type: "ask", item_id: "unassigned-ask", title: "Unassigned ask" },
      { event_type: "work_completed", item_type: "task", work_type: "task", item_id: "event-done", work_id: "event-done", status: "done", title: "Event done task", assigned_agent: "worker-a" },
    ],
    chores: [
      { slug: "assigned-chore", title: "Assigned chore", status: "in_progress", agent: "worker-a" },
      { slug: "unassigned-chore", title: "Unassigned chore", status: "queued" },
    ],
  }
  const visible = buildProgressPayload(base)
  assert.deepEqual(visible.items.map((item) => item.id), [
    "task:done-task", "task:stage-task", "task:assigned", "task:event-done", "ask:assigned-ask", "ask:unassigned-ask",
    "chore:assigned-chore", "chore:unassigned-chore",
  ])
    assert.equal(visible.items.find((item) => item.id === "task:done-task").requires_ack, true)
    assert.equal(visible.items.find((item) => item.id === "task:done-task").status, "merge_ready")
  assert.deepEqual([visible.items.find((item) => item.id === "task:stage-task").status,
    visible.items.find((item) => item.id === "task:stage-task").requires_ack], ["merge_ready", true])
  assert.deepEqual([visible.items.find((item) => item.id === "task:event-done").status,
    visible.items.find((item) => item.id === "task:event-done").requires_ack], ["working", false])

  const acknowledged = buildProgressPayload({
    ...base,
    events: [...base.events, {
      event_type: "user_acknowledged",
      item_type: "task",
      work_type: "task",
      item_id: "done-task",
      work_id: "done-task",
      source_agent: "user",
      status: "acknowledged",
    }, {
      event_type: "user_acknowledged",
      item_type: "task",
      work_type: "task",
      item_id: "stage-task",
      work_id: "stage-task",
      source_agent: "user",
      status: "acknowledged",
    }],
  })
  assert.equal(acknowledged.items.some((item) => item.id === "task:done-task"), false)
  assert.equal(acknowledged.items.some((item) => item.id === "task:stage-task"), false)
})

test("a queued task shows on the board before the task master assigns a helper", () => {
  const visible = buildProgressPayload({
    events: [
      { event_type: "progress", item_type: "task", work_type: "task", item_id: "86bcqueue1", work_id: "86bcqueue1", source_agent: "opencode-master", status: "queued", title: "Queued task", summary: "contract approved" },
      // A working task with no assignment stays hidden, as before.
      { event_type: "progress", item_type: "task", work_type: "task", item_id: "86bcnolink", work_id: "86bcnolink", source_agent: "someone", status: "working", summary: "unlinked" },
    ],
    chores: [],
  })
  const queued = visible.items.find((item) => item.id === "task:86bcqueue1")
  assert.deepEqual([queued?.status, queued?.agent, queued?.title], ["queued", null, "Queued task"])
  assert.equal(visible.items.some((item) => item.id === "task:86bcnolink"), false)
})

test("acknowledgement events dismiss finished tasks, asks, and chores without deleting chore records", () => {
  const chores = [
    { id: "chore:done-chore", slug: "done-chore", title: "Done chore", status: "done" },
    { id: "chore:cancelled-chore", slug: "cancelled-chore", title: "Cancelled chore", status: "cancelled" },
    { id: "chore:queued-chore", slug: "queued-chore", title: "Queued chore", status: "queued" },
  ]
  const events = [
    ...["done-task", "cancelled-task"].map((id) => ({
      event_type: "work_assigned", item_type: "task", work_type: "task", item_id: id,
      work_id: id, source: "@task", assigned_agent: "synthetic-agent", status: "in_progress",
    })),
    { event_type: "progress", item_type: "task", work_type: "task", item_id: "done-task", work_id: "done-task", source_agent: "task-master", status: "merge_ready", summary: "Ready to merge" },
    ...[
      ["done-ask", "done"], ["cancelled-ask", "cancelled"], ["open-ask", "open"],
    ].map(([id, status]) => ({
      event_type: "ask", item_type: "ask", item_id: id, title: id, status,
    })),
    ...[
      ["task", "done-task"], ["ask", "done-ask"], ["chore", "done-chore"],
    ].map(([type, id]) => ({
      event_type: "user_acknowledged", item_type: type, work_type: type,
      item_id: id, work_id: id, source_agent: "user", status: "acknowledged",
    })),
  ]
  const payload = buildProgressPayload({
    chores,
    events,
  })

  assert.deepEqual(payload.items.map((item) => item.id).sort(), [
    "ask:cancelled-ask", "ask:open-ask", "chore:cancelled-chore", "chore:queued-chore", "task:cancelled-task",
  ])
  for (const id of ["ask:cancelled-ask", "chore:cancelled-chore"]) {
    assert.equal(payload.items.find((item) => item.id === id).requires_ack, true)
  }
  assert.deepEqual([payload.items.find((item) => item.id === "task:cancelled-task").status,
    payload.items.find((item) => item.id === "task:cancelled-task").requires_ack], ["working", false])
  assert.equal(chores.some((chore) => chore.slug === "done-chore"), true)
})

test("user acknowledgement events accept task, ask, and chore item types", async () => {
  await withTempRoot(async (root) => {
    const eventPath = join(root, "chores", "events.jsonl")
    for (const type of ["task", "ask", "chore"]) {
      await appendProgressEvent({
        event_type: "user_acknowledged",
        item_type: type,
        work_type: type,
        item_id: `synthetic-${type}`,
        work_id: `synthetic-${type}`,
        source_agent: "user",
        status: "acknowledged",
        summary: `Dismissed synthetic ${type}`,
      }, { eventPath })
    }
    const events = await readProgressEvents(eventPath)
    assert.deepEqual(events.map((event) => event.work_type), ["task", "ask", "chore"])
  })
})

test("progress item presentation supports card dismissal and in-progress-only chore actions", () => {
  const payload = buildProgressPayload({
    chores: [
      { slug: "done-chore", title: "Done chore", status: "done" },
      { slug: "cancelled-chore", title: "Cancelled chore", status: "cancelled" },
      { slug: "needs-review-chore", title: "Needs review chore", status: "needs_review" },
      { slug: "reviewed-chore", title: "Reviewed chore", status: "reviewed" },
      { slug: "active-chore", title: "Active chore", status: "in_progress" },
      { slug: "queued-chore", title: "Queued chore", status: "queued" },
      { slug: "blocked-chore", title: "Blocked chore", status: "blocked" },
    ],
    events: [
      ...["finished-task", "active-task"].map((id) => ({
        event_type: "work_assigned", item_type: "task", work_type: "task", item_id: id,
        work_id: id, source: "@task", assigned_agent: "synthetic-worker", status: "in_progress",
      })),
      { event_type: "progress", item_type: "task", work_type: "task", item_id: "finished-task", work_id: "finished-task", source_agent: "task-master", status: "merge_ready", summary: "Ready to merge" },
      { event_type: "work_assigned", item_type: "task", work_type: "task", item_id: "merge-task", work_id: "merge-task", source: "@task", assigned_agent: "synthetic-worker", status: "in_progress" },
      { event_type: "progress", item_type: "task", work_type: "task", item_id: "merge-task", work_id: "merge-task", source_agent: "task-master", status: "merge_ready", summary: "Ready to merge" },
      { event_type: "ask", item_type: "ask", item_id: "cancelled-ask", title: "Cancelled ask", status: "cancelled" },
      { event_type: "ask", item_type: "ask", item_id: "active-ask", title: "Active ask", status: "open" },
    ],
  })
  const byId = new Map(payload.items.map((item) => [item.id, item]))

  for (const id of ["task:finished-task", "task:merge-task", "ask:cancelled-ask", "chore:done-chore", "chore:cancelled-chore"]) {
    assert.equal(progressItemPresentation(byId.get(id)).dismissOnClick, true, id)
  }
  for (const id of ["task:active-task", "ask:active-ask", "chore:needs-review-chore", "chore:reviewed-chore", "chore:queued-chore", "chore:blocked-chore"]) {
    assert.equal(progressItemPresentation(byId.get(id)).dismissOnClick, false, id)
  }
  assert.equal(progressItemPresentation(byId.get("chore:done-chore")).statusAccent, "done")
  assert.equal(progressItemPresentation(byId.get("chore:needs-review-chore")).statusAccent, "review")
  assert.equal(progressItemPresentation(byId.get("chore:reviewed-chore")).statusAccent, "review")
  assert.equal(progressItemPresentation(byId.get("chore:active-chore")).statusAccent, "progress")
  assert.equal(byId.get("task:merge-task").status, "merge_ready")
  assert.equal(progressItemPresentation(byId.get("task:merge-task")).statusAccent, "done")
  for (const id of ["chore:done-chore", "chore:cancelled-chore", "chore:queued-chore", "chore:needs-review-chore", "chore:reviewed-chore", "chore:blocked-chore"]) {
    assert.equal(progressItemPresentation(byId.get(id)).showChoreActions, false, id)
  }
  assert.equal(progressItemPresentation(byId.get("chore:active-chore")).showChoreActions, true)
})

test("task cards read only a safe stage field from task.yaml", async () => {
  await withTempRoot(async (root) => {
    const folder = join(root, "tasks", "synthetic-task")
    await mkdir(folder, { recursive: true })
    await mkdir(join(root, "chores", "wip"), { recursive: true })
    await writeFile(join(folder, "task.yaml"), "status: folder_review\nresolution_notes: private details stay unread\n")
    await writeFile(join(root, "chores", "events.jsonl"), `${JSON.stringify({
      event_type: "work_assigned", item_type: "task", work_type: "task", item_id: "synthetic-task",
      work_id: "synthetic-task", source: "@task", assigned_agent: "helper-a", status: "in_progress",
    })}\n`)
    assert.equal(await readTaskFolderStage(root, "synthetic-task"), "folder_review")
    assert.equal(await readTaskFolderStage(root, "../outside"), null)
    await writeFile(join(folder, "task.yaml"), "status: approved\nresolution_notes: private details stay unread\n")
    assert.equal(await readTaskFolderStage(root, "synthetic-task"), "approved")
    const payload = await readProgressBoard({ repoRoot: root })
    const task = payload.items.find((item) => item.id === "task:synthetic-task")
    assert.equal(task.status, "approved")
    assert.doesNotMatch(JSON.stringify(payload), /private details stay unread/)
  })
})

test("progress agent badges render as markup and escape agent names", () => {
  const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char])
  const markup = progressMetaMarkup({ agent: "worker <safe>" }, escapeHtml)
  assert.match(markup, /^<button class="progress-agent-link"/)
  assert.doesNotMatch(markup, /&lt;button/)
  assert.match(markup, /worker &lt;safe&gt;/)
})

test("agent work labels use the latest open assignment and link task and ask rows", () => {
  const payload = buildProgressPayload({
    chores: [{ slug: "finished-chore", title: "Finished chore", status: "review" }],
    events: [
      { event_type: "helper_started", item_type: "chore", item_id: "finished-chore", agent_name: "worker-a", pane_id: "w3:p1" },
      { event_type: "work_assigned", item_type: "task", work_type: "task", item_id: "86bcnr3er", work_id: "86bcnr3er", source: "agent-work-link", title: "Linked subtask", assigned_agent: "pane:w2:p4", agent_name: "pane:w2:p4", pane_id: "w2:p4", status: "assigned" },
      { event_type: "ask", item_type: "ask", item_id: "ask-1", title: "Synthetic ask", status: "open" },
      { event_type: "work_assigned", item_type: "ask", work_type: "ask", item_id: "ask-1", work_id: "ask-1", source: "agent-work-link", assigned_agent: "ask-worker", title: "Synthetic ask", status: "in_progress" },
    ],
    agents: [
      { name: "worker-a", pane_id: "w3:p1", agent: "opencode", agent_status: "done" },
      { name: "pane w2:p4", pane_id: "w2:p4", agent: "claude", agent_status: "working" },
      { name: "ask-worker", pane_id: "w3:p9", agent: "opencode", agent_status: "working" },
    ],
  })

  const task = payload.items.find((item) => item.id === "task:86bcnr3er")
  const ask = payload.items.find((item) => item.id === "ask:ask-1")
  const claude = payload.agents.find((agent) => agent.pane === "w2:p4")
  const oldWorker = payload.agents.find((agent) => agent.name === "worker-a")
  assert.equal(task.title, "Linked subtask")
  assert.equal(task.agent, "pane:w2:p4")
  assert.equal(ask.agent, "ask-worker")
  assert.equal(claude.assigned_work_type, "task")
  assert.equal(claude.assigned_work_id, "86bcnr3er")
  assert.equal(claude.assigned_work_key, "task:86bcnr3er")
  assert.equal(oldWorker.assigned_work_key, null)

  const completed = buildProgressPayload({
    chores: [{ slug: "finished-chore", title: "Finished chore", status: "review" }],
    events: [
      { event_type: "work_assigned", item_type: "task", work_type: "task", item_id: "86bcnr3er", work_id: "86bcnr3er", source: "agent-work-link", assigned_agent: "pane:w2:p4", pane_id: "w2:p4", title: "Linked subtask", status: "assigned" },
      { event_type: "progress", item_type: "task", work_type: "task", item_id: "86bcnr3er", work_id: "86bcnr3er", source_agent: "task-master", status: "merge_ready", summary: "Ready to merge" },
    ],
    agents: [{ name: "pane w2:p4", pane_id: "w2:p4", agent: "claude", agent_status: "done" }],
  })
  assert.equal(completed.agents[0].assigned_work_key, null)
  assert.equal(completed.items.find((item) => item.id === "task:86bcnr3er").requires_ack, true)
})

test("agent panel receives an explicit profile record for an unnamed Claude pane", () => {
  const payload = buildProgressPayload({
    events: [{
      event_type: "agent_profile_recorded",
      item_type: "agent",
      item_id: "w2:p4",
      agent_name: "pane:w2:p4",
      pane_id: "w2:p4",
      profile: "claude-team",
      status: "recorded",
    }],
    agents: [{ name: "pane:w2:p4", pane_id: "w2:p4", agent: "claude", agent_status: "working" }],
  })
  assert.equal(payload.agents[0].profile, "claude-team")
})

test("live Herdr status wins over an older agent status event in the progress API", async () => {
  await withTempRoot(async (root) => {
    await mkdir(join(root, "chores", "wip"), { recursive: true })
    const oldEvent = {
      event_id: "old-agent-status",
      event_type: "agent_status_changed",
      item_type: "agent",
      work_type: "agent",
      item_id: "w5:p2",
      work_id: "w5:p2",
      agent_name: "worker-a",
      pane_id: "w5:p2",
      previous_status: "idle",
      from_status: "idle",
      status: "working",
      timestamp: "2026-10-27T02:00:00Z",
      updated_at: "2026-10-27T02:00:00Z",
    }
    await writeFile(join(root, "chores", "events.jsonl"), `${JSON.stringify(oldEvent)}\n`)
    const payload = await readProgressBoard({
      repoRoot: root,
      agents: [{ agent: "opencode", name: "worker-a", pane_id: "w5:p2", agent_status: "done", interactive_ready: true }],
      generatedAt: "2026-10-27T03:00:00Z",
    })
    assert.equal(payload.agents[0].agent_state, "idle")
    assert.equal(payload.agents[0].herdr_status, "done")
    assert.equal(payload.agents[0].last_update, "2026-10-27T02:00:00Z")
    assert.equal(payload.events[0].previous_agent_state, "idle")
    assert.equal(payload.events[0].previous_herdr_status, "idle")
    assert.equal(payload.events[0].agent_state, "active")
    assert.equal(payload.events[0].herdr_status, "working")
    assert.equal(Object.hasOwn(payload.events[0], "status"), false)
  })
})

test("append-only event log preserves ask and progress records", async () => {
  await withTempRoot(async (root) => {
    const log = join(root, "chores", "events.jsonl")
    const script = join(repoRoot, "scripts", "append-progress-event.mjs")
    const env = { ...process.env, QA_DASHBOARD_ROOT: root }
    const first = JSON.parse(execFileSync(process.execPath, [script, JSON.stringify({
      event_type: "ask", item_type: "ask", item_id: "ask-a", source_agent: "synthetic-worker", title: "Synthetic ask",
    })], { env, encoding: "utf8" }))
    execFileSync(process.execPath, [script, JSON.stringify({
      event_type: "progress", item_type: "ask", item_id: "ask-a", source_agent: "synthetic-worker", progress: "Synthetic progress",
    })], { env })
    const lines = (await readFile(log, "utf8")).trim().split("\n")
    assert.equal(lines.length, 2)
    assert.equal(JSON.parse(lines[0]).event_id, first.event_id)
    assert.equal(JSON.parse(lines[1]).event_type, "progress")
    assert.equal(JSON.parse(lines[0]).work_id, "ask-a")
    assert.equal(JSON.parse(lines[0]).work_type, "ask")
    assert.equal(JSON.parse(lines[0]).source_agent, "synthetic-worker")
    assert.equal(Array.isArray(JSON.parse(lines[0]).changed_files), true)
    assert.equal(Array.isArray(JSON.parse(lines[0]).checks), true)
  })
})

test("event log rejects sensitive summaries and non-relative changed files", async () => {
  await withTempRoot(async (root) => {
    const eventPath = join(root, "chores", "events.jsonl")
    await assert.rejects(appendProgressEvent({
      event_type: "work_completed", item_type: "task", item_id: "task-a", source_agent: "worker-a",
      status: "done", summary: "Task done",
    }, { eventPath }), /tasks do not use work_completed.*task stage statuses/)
    await assert.rejects(appendProgressEvent({
      event_type: "progress", item_type: "task", item_id: "task-a", source_agent: "worker-a",
      status: "ready_for_review", summary: "Old review stage",
    }, { eventPath }), /task progress status must be a task stage/)
    await assert.rejects(readFile(eventPath, "utf8"), { code: "ENOENT" })
    const taskStage = await appendProgressEvent({
      event_type: "progress", item_type: "task", item_id: "task-a", source_agent: "worker-a",
      status: "folder_review", summary: "Folder ready for master review",
    }, { eventPath })
    assert.equal(taskStage.status, "folder_review")
    await assert.rejects(appendProgressEvent({
      event_type: "progress", item_type: "chore", item_id: "safe-id", source_agent: "worker-a",
      progress: "Contact me at person@example.test",
    }, { eventPath }), /contains sensitive data/)
    await assert.rejects(appendProgressEvent({
      event_type: "work_completed", item_type: "chore", item_id: "safe-id", source_agent: "worker-a",
      status: "review", summary: "Checks passed", changed_files: ["../private.txt"],
    }, { eventPath }), /repo-relative paths/)
  })
})

test("event validation rejects phone numbers but accepts long numeric and hex identifiers", async () => {
  await withTempRoot(async (root) => {
    const eventPath = join(root, "chores", "events.jsonl")
    for (const phone of ["415-555-0132", "+1 (415) 555-0132"]) {
      await assert.rejects(appendProgressEvent({
        event_type: "progress", item_type: "chore", item_id: "safe", source_agent: "worker-a",
        progress: `Call ${phone}`,
      }, { eventPath }), /contains sensitive data/)
    }
    const event = await appendProgressEvent({
      event_type: "progress", item_type: "chore", item_id: "safe", source_agent: "worker-a",
      progress: "Tracker list ids 900000000001 and 900000000002; hex id abcdef0123456789abcdef",
    }, { eventPath })
    assert.equal(event.status, "in_progress")
    assert.match(event.summary, /900000000001/)
  })
})

test("helper subscription exposes only events assigned to its agent and work ID", async () => {
  await withTempRoot(async (root) => {
    const eventPath = join(root, "chores", "events.jsonl")
    const appendScript = join(repoRoot, "scripts", "append-progress-event.mjs")
    const env = { ...process.env, QA_DASHBOARD_ROOT: root, PROGRESS_EVENT_LOG: eventPath }
    const common = {
      event_type: "work_assigned",
      item_type: "chore",
      source_agent: "task-master",
      profile: "opencode",
      model: "openai/gpt-6-luna",
      status: "queued",
      summary: "Synthetic assignment",
      task_contract: "Synthetic test only; do not edit files.",
      worker_briefing_path: ".claude/skills/chore/agents/worker.md",
      chore_folder_path: "chores/wip/synthetic-a",
    }
    execFileSync(process.execPath, [appendScript, JSON.stringify({
      ...common, item_id: "work-a", work_id: "work-a", work_type: "chore", assigned_agent: "worker-a",
    })], { env })
    execFileSync(process.execPath, [appendScript, JSON.stringify({
      ...common, item_id: "work-b", work_id: "work-b", work_type: "chore", assigned_agent: "worker-b",
    })], { env })
    const output = execFileSync(process.execPath, [join(repoRoot, "scripts", "read-progress-events.mjs"),
      "--subscriber", "helper", "--agent", "worker-a", "--work-id", "work-a"], { env, encoding: "utf8" })
    const subscription = JSON.parse(output)
    assert.equal(subscription.events.length, 1)
    assert.equal(subscription.events[0].assigned_agent, "worker-a")
    assert.equal(subscription.events[0].work_id, "work-a")
  })
})

test("status script changes only a temporary chore and publishes each change", async () => {
  await withTempRoot(async (root) => {
    const choreDir = join(root, "chores", "wip", "synthetic")
    await mkdir(choreDir, { recursive: true })
    const recordPath = join(choreDir, "chore.yaml")
    await writeFile(recordPath, `kind: chore
created_at: "2026-10-27T00:00:00Z"
status: queued
blocked:
  waiting_on: null
request: Synthetic status test
profile: opencode
model: openai/gpt-6-luna
`)
    const script = join(repoRoot, "scripts", "set-chore-status.mjs")
    const env = { ...process.env, QA_DASHBOARD_ROOT: root }
    // `assigned` is a read alias: writing it records in_progress.
    execFileSync(process.execPath, [script, "synthetic", "assigned"], { env })
    execFileSync(process.execPath, [script, "synthetic", "queued"], { env })
    const record = await readFile(recordPath, "utf8")
    assert.match(record, /^status: queued$/m)
    assert.match(record, /^created_at: "2026-10-27T00:00:00Z"$/m)
    const events = (await readFile(join(root, "chores", "events.jsonl"), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line))
    assert.deepEqual(events.map((event) => event.status), ["in_progress", "queued"])
    assert.equal((await readFile(recordPath, "utf8")).includes("Synthetic status test"), true)
  })
})

test("cancelling a synthetic chore leaves its folder in the work queue", async () => {
  await withTempRoot(async (root) => {
    const choreDir = join(root, "chores", "wip", "cancel-me")
    await mkdir(choreDir, { recursive: true })
    const recordPath = join(choreDir, "chore.yaml")
    await writeFile(recordPath, `created_at: "2026-10-27T00:00:00Z"\nstatus: queued\nrequest: Synthetic cancellation\n`)
    execFileSync(process.execPath, [join(repoRoot, "scripts", "set-chore-status.mjs"), "cancel-me", "cancelled"], {
      env: { ...process.env, QA_DASHBOARD_ROOT: root },
    })
    assert.match(await readFile(recordPath, "utf8"), /^status: cancelled$/m)
    assert.equal((await readFile(recordPath, "utf8")).includes("created_at: \"2026-10-27T00:00:00Z\""), true)
  })
})

test("read-only progress board handles an unavailable inventory source without hiding local work", async () => {
  await withTempRoot(async (root) => {
    const choreDir = join(root, "chores", "wip", "local")
    await mkdir(choreDir, { recursive: true })
    await writeFile(join(choreDir, "chore.yaml"), `created_at: "2026-10-27T00:00:00Z"\nstatus: queued\nowner: Local owner\nrequest: Local chore\n`)
    const payload = await readProgressBoard({ repoRoot: root, workdayError: "synthetic source unavailable" })
    assert.equal(payload.items.length, 1)
    assert.equal(payload.items[0].title, "Local chore")
    assert.deepEqual(payload.errors, ["synthetic source unavailable"])
  })
})
