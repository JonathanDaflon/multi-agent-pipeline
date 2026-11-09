import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { writeFakeHerdrBinary } from "../src/herdr/fake-herdr.mjs"
import {
  buildMasterHandoff,
  formatMasterHandoff,
  MASTER_HANDOFF_MAX_CHARS,
  recentMasterChores,
  writeMasterHandoff,
} from "../src/master-handoff.mjs"

const NOW = new Date("2026-10-29T12:00:00.000Z")

async function withRepo(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-master-handoff-"))
  try {
    await mkdir(join(root, "chores", "wip"), { recursive: true })
    await writeFile(join(root, "chores", "events.jsonl"), "")
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function writeChore(root, slug, status, request = "Private chore request text") {
  const folder = join(root, "chores", "wip", slug)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, "chore.yaml"), `kind: chore\nstatus: ${status}\nrequest: ${request}\n`)
}

async function writeEvents(root, events) {
  await writeFile(join(root, "chores", "events.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`)
}

test("handoff includes the boot summary, recent master chores, and unanswered ask ids only", async () => {
  await withRepo(async (root) => {
    await writeChore(root, "review-this", "needs_review")
    const events = [
      {
        event_id: "review-event", event_type: "chore_status_changed", item_type: "chore",
        item_id: "review-this", from_status: "in_progress", status: "needs_review",
        agent: "opencode-master", timestamp: "2026-10-29T11:30:00.000Z", summary: "submitted",
      },
      {
        event_id: "ask-open", event_type: "ask", item_type: "ask", item_id: "ask-17",
        assigned_agent: "task-master", title: "Sensitive ask title", timestamp: "2026-10-29T11:45:00.000Z",
      },
      {
        event_id: "ask-closed", event_type: "ask", item_type: "ask", item_id: "ask-18",
        assigned_agent: "task-master", title: "Answered ask", timestamp: "2026-10-29T11:40:00.000Z",
      },
      {
        event_id: "ask-done", event_type: "work_completed", item_type: "ask", work_type: "ask",
        item_id: "ask-18", work_id: "ask-18", source_agent: "opencode-master", timestamp: "2026-10-29T11:50:00.000Z",
      },
      {
        event_id: "stale", event_type: "chore_status_changed", item_type: "chore",
        item_id: "old-chore", status: "in_progress", agent: "opencode-master", timestamp: "2026-10-29T09:00:00.000Z",
      },
    ]
    await writeEvents(root, events)

    const snapshot = await buildMasterHandoff({ repoRoot: root, masterProfile: "opencode", now: NOW })
    assert.deepEqual(snapshot.needs_review, [{ slug: "review-this", submitted_by: "opencode-master" }])
    assert.deepEqual(snapshot.recent_master_chores, [{ slug: "review-this", status: "needs_review" }])
    assert.deepEqual(snapshot.unanswered_asks, [{ id: "ask-17" }])
    assert.doesNotMatch(JSON.stringify(snapshot), /Private chore request|Sensitive ask title|Answered ask/)
    assert.ok(formatMasterHandoff(snapshot).length <= MASTER_HANDOFF_MAX_CHARS)
  })
})

test("recent master chores use only the last two hours and the last event per chore", () => {
  const chores = recentMasterChores([
    { event_type: "chore_status_changed", item_type: "chore", item_id: "fresh", status: "in_progress", agent: "claude-master", timestamp: "2026-10-29T10:01:00.000Z" },
    { event_type: "chore_status_changed", item_type: "chore", item_id: "fresh", status: "needs_review", agent: "claude-master", timestamp: "2026-10-29T11:00:00.000Z" },
    { event_type: "chore_status_changed", item_type: "chore", item_id: "stale", status: "done", agent: "claude-master", timestamp: "2026-10-29T09:59:59.000Z" },
    { event_type: "chore_status_changed", item_type: "chore", item_id: "helper-owned", status: "in_progress", agent: "helper-a", timestamp: "2026-10-29T11:59:00.000Z" },
  ], new Set(["claude-master"]), { now: NOW })
  assert.deepEqual(chores, [{ slug: "fresh", status: "needs_review" }])
})

test("open ask becomes the next action when no task master blocker is waiting", async () => {
  await withRepo(async (root) => {
    await writeEvents(root, [{
      event_id: "ask", event_type: "ask", item_type: "ask", item_id: "ask-9",
      assigned_agent: "task-master", source_agent: "user", title: "Ask title",
    }])
    const snapshot = await buildMasterHandoff({ repoRoot: root, masterProfile: "opencode", now: NOW })
    assert.equal(snapshot.next_action, "answer ask-9")
  })
})

test("Claude Team handoff exposes counts and status only", async () => {
  await withRepo(async (root) => {
    await writeChore(root, "private-slug", "blocked")
    await writeEvents(root, [{
      event_id: "ask", event_type: "ask", item_type: "ask", item_id: "private-ask",
      assigned_agent: "task-master", title: "private title", timestamp: NOW.toISOString(),
    }])
    const snapshot = await buildMasterHandoff({ repoRoot: root, masterProfile: "claude-team", now: NOW })
    const text = JSON.stringify(snapshot)
    assert.doesNotMatch(text, /private-slug|private-ask|private title|recent_master_chores|unanswered_asks/)
    assert.equal(snapshot.blocked_count, 1)
    assert.equal(snapshot.open_asks_count, 1)
    assert.equal(snapshot.recent_master_chore_count, 0)
  })
})

test("handoff writer creates a private file in the configured state directory", async () => {
  await withRepo(async (root) => {
    const stateDir = join(root, "state")
    const result = await writeMasterHandoff({
      repoRoot: root,
      stateDir,
      now: NOW,
      masterProfile: "opencode",
    })
    assert.equal(result.path, join(stateDir, "master-handoff.md"))
    assert.ok(result.bytes < 6_000)
    const contents = await readFile(result.path, "utf8")
    assert.match(contents, /^# Master handoff\n\n```json\n/)
    assert.ok(contents.length <= MASTER_HANDOFF_MAX_CHARS)
    assert.equal((await stat(result.path)).mode & 0o777, 0o600)
    assert.throws(() => formatMasterHandoff({ huge: "x".repeat(MASTER_HANDOFF_MAX_CHARS + 10) }), /exceeds/)
  })
})

test("master-handoff CLI writes the file and prints only bounded metadata", async () => {
  await withRepo(async (root) => {
    const stateDir = join(root, "configured-state")
    const agentList = join(root, "agents.json")
    const herdr = await writeFakeHerdrBinary(join(root, "herdr-fake"))
    await writeFile(agentList, JSON.stringify({ result: { agents: [] } }))
    const script = new URL("../scripts/master-handoff.mjs", import.meta.url).pathname
    const result = JSON.parse(execFileSync(process.execPath, [script], {
      cwd: root,
      env: {
        ...process.env,
        QA_DASHBOARD_ROOT: root,
        QA_DASHBOARD_STATE_DIR: stateDir,
        QA_DASHBOARD_API_PORT: "1",
        QA_DASHBOARD_MASTER_PROFILE: "opencode",
        HERDR_BIN_PATH: herdr,
        TEST_AGENT_LIST: agentList,
      },
      encoding: "utf8",
    }))
    assert.equal(result.path, join(stateDir, "master-handoff.md"))
    assert.ok(result.characters <= MASTER_HANDOFF_MAX_CHARS)
    assert.ok((await readFile(result.path, "utf8")).includes("Master handoff"))
  })
})
