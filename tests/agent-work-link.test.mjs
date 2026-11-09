import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { linkAgentWork, parseLinkAgentWorkArgs } from "../src/agent-work-link.mjs"
import { appendProgressEvent } from "../src/progress-events.mjs"
import { writeFakeHerdrBinary } from "../src/herdr/fake-herdr.mjs"

const repoRoot = new URL("..", import.meta.url).pathname
const script = join(repoRoot, "scripts", "link-agent-work.mjs")
const appendScript = join(repoRoot, "scripts", "append-progress-event.mjs")

async function withTempRoot(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-agent-work-link-"))
  try { await run(root) }
  finally { await rm(root, { recursive: true, force: true }) }
}

async function setup(root) {
  await mkdir(join(root, "chores", "wip", "agent-work-labels"), { recursive: true })
  const eventPath = join(root, "chores", "events.jsonl")
  const agentsPath = join(root, "agents.json")
  const herdrStub = join(root, "herdr-stub")
  await writeFile(agentsPath, JSON.stringify({ result: { agents: [
    { agent: "claude", agent_status: "idle", name: "existing-claude", pane_id: "w2:p4", cwd: "/workspace/app" },
  ] } }))
  await writeFakeHerdrBinary(herdrStub)
  return {
    eventPath,
    env: {
      ...process.env,
      QA_DASHBOARD_ROOT: root,
      QA_DASHBOARD_APPEND_SCRIPT: appendScript,
      PROGRESS_EVENT_LOG: eventPath,
      HERDR_BIN_PATH: herdrStub,
      TEST_AGENT_LIST: agentsPath,
    },
  }
}

test("link script links a visible Claude agent without source-system writes", async () => {
  await withTempRoot(async (root) => {
    const context = await setup(root)
    await writeFile(join(root, "agents.json"), JSON.stringify({ result: { agents: [
      { agent: "claude", agent_status: "idle", pane_id: "w2:p4", cwd: "/workspace/app" },
    ] } }))
    const output = execFileSync(process.execPath, [script, "w2:p4", "task", "86bcnr3er", "--title", "Linked subtask"], {
      env: context.env,
      encoding: "utf8",
    })
    const result = JSON.parse(output)
    assert.equal(result.linked, true)
    assert.equal(result.agent, "pane:w2:p4")
    assert.equal(result.pane, "w2:p4")

    const events = (await readFile(context.eventPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    assert.equal(events.length, 1)
    assert.equal(events[0].event_type, "work_assigned")
    assert.equal(events[0].source, "agent-work-link")
    assert.equal(events[0].work_type, "task")
    assert.equal(events[0].work_id, "86bcnr3er")
    assert.equal(events[0].assigned_agent, "pane:w2:p4")
    assert.equal(events[0].title, "Linked subtask")
  })
})

test("agent-work function is idempotent and refuses a second open work item", async () => {
  await withTempRoot(async (root) => {
    const context = await setup(root)
    await appendProgressEvent({
      event_type: "work_assigned",
      item_type: "task",
      item_id: "86bcnr3er",
      work_id: "86bcnr3er",
      work_type: "task",
      source_agent: "task-master",
      assigned_agent: "existing-claude",
      agent_name: "existing-claude",
      pane_id: "w2:p4",
      profile: "claude",
      model: "not-reported",
      status: "assigned",
      source: "agent-work-link",
      title: "Linked subtask",
      summary: "Linked existing agent to task 86bcnr3er",
      task_contract: "Link existing agent work. Do not update source systems.",
      worker_briefing_path: ".claude/skills/chore/agents/worker.md",
      chore_folder_path: "chores/wip/agent-work-labels",
    }, { eventPath: context.eventPath })

    const agents = JSON.parse(await readFile(join(root, "agents.json"), "utf8")).result.agents
    const herdr = { list: async () => agents }
    const existing = await linkAgentWork({ repoRoot: root, eventPath: context.eventPath, target: "existing-claude", workType: "task", workId: "86bcnr3er", herdr })
    assert.equal(existing.existing, true)
    assert.throws(
      () => parseLinkAgentWorkArgs(["w2:p4", "ask", "ask-2", "--bad"]),
      /Usage:/,
    )
    await assert.rejects(
      linkAgentWork({ repoRoot: root, eventPath: context.eventPath, target: "w2:p4", workType: "ask", workId: "ask-2", herdr }),
      /agent already has open linked work/,
    )
    assert.equal((await readFile(context.eventPath, "utf8")).trim().split("\n").length, 1)
  })
})
