#!/usr/bin/env node

import { execFile } from "node:child_process"
import { access } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { appendProgressEvent } from "../src/progress-events.mjs"
import { resolveRepoRoot } from "../src/repo-root.mjs"
import { getConfig } from "../src/core/config.mjs"
import { normalizeWaitingOn } from "../src/core/waiting-on.mjs"

const execFileAsync = promisify(execFile)
const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const REPO_ROOT = resolveRepoRoot(import.meta.url)
const CONFIG = getConfig({ root: REPO_ROOT })
const EVENT_PATH = CONFIG.environment.PROGRESS_EVENT_LOG
const HELPER_WAKE_SCRIPT = join(SCRIPT_ROOT, "scripts", "helper-wake.mjs")
const ITEM_TYPES = new Set(["task", "ask", "chore"])
const TASK_STAGES = new Set([
  "queued", "working", "folder_review", "pr_open", "ci_checks", "coderabbit", "human_review",
  "merge_ready", "merged", "published", "blocked",
])
const CHORE_PROGRESS_STAGES = new Set(["in_progress", "blocked"])
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/
const IDENTITY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/

function usage() {
  return "Usage: scripts/publish.mjs <task|ask|chore> <id> <status> <summary|-> [--title text] [--waiting-on task-master|user|host] [--files path ...] [--checks text] [--done] [--notify|--no-notify]"
}

function parseArgs(argv) {
  const [itemType, itemId, status, summary, ...rest] = argv
  if (!itemType || !ITEM_TYPES.has(itemType) || !itemId || !status || summary == null) throw new Error(usage())
  const options = { title: null, waitingOn: null, files: [], checks: [], done: false, notify: null }
  while (rest.length) {
    const flag = rest.shift()
    if (flag === "--done") {
      if (options.done) throw new Error("--done was provided more than once")
      options.done = true
    } else if (flag === "--notify" || flag === "--no-notify") {
      if (options.notify != null) throw new Error("choose only one of --notify or --no-notify")
      options.notify = flag === "--notify"
    } else if (flag === "--title" || flag === "--waiting-on" || flag === "--checks") {
      if (!rest.length || rest[0].startsWith("--")) throw new Error(`${flag} requires a value`)
      const value = rest.shift()
      if (flag === "--title") {
        if (options.title) throw new Error("--title was provided more than once")
        options.title = value
      } else if (flag === "--waiting-on") {
        if (options.waitingOn) throw new Error("--waiting-on was provided more than once")
        options.waitingOn = value
      } else options.checks.push(value)
    } else if (flag === "--files") {
      let count = 0
      while (rest.length && !rest[0].startsWith("--")) {
        options.files.push(rest.shift())
        count += 1
      }
      if (!count) throw new Error("--files requires one or more paths")
    } else {
      throw new Error(`unknown option: ${flag}`)
    }
  }
  return { itemType, itemId, status, summary, options }
}

function validateCommand({ itemType, itemId, status, summary, options }) {
  if (!IDENTITY.test(itemId)) throw new Error("id must contain only letters, digits, dot, underscore, colon, or hyphen")
  if (!String(summary).trim()) throw new Error("summary is required")
  if (options.title && itemType !== "ask") throw new Error("--title is only valid for asks")
  if (options.waitingOn && status !== "blocked") throw new Error("--waiting-on is only valid for blocked progress")

  if (options.done) {
    if (itemType === "task") throw new Error("tasks do not use --done; publish a task stage instead")
    const expected = itemType === "chore" ? "review" : "done"
    if (status !== expected) throw new Error(`--done status must be ${expected} for ${itemType}`)
    return
  }

  if (itemType === "ask" && status !== "open") throw new Error("ask status must be open; use --done to complete an ask")
  if (itemType === "chore" && !CHORE_PROGRESS_STAGES.has(status)) {
    throw new Error("chore progress status must be in_progress or blocked; use --done for review")
  }
  if (itemType === "task" && !TASK_STAGES.has(status)) {
    throw new Error(`task status must be a task stage: ${[...TASK_STAGES].join(", ")}`)
  }
  if (status === "blocked" && !options.waitingOn) throw new Error("blocked progress requires --waiting-on task-master|user|host")
  if (options.waitingOn) {
    options.waitingOn = normalizeWaitingOn(options.waitingOn)
    if (!options.waitingOn) throw new Error("--waiting-on must be task-master, user, or host")
  }
  for (const file of options.files) {
    if (!file || file.startsWith("/") || file.startsWith("~") || file.split(/[\\/]/).includes("..")) {
      throw new Error("--files paths must be repo-relative")
    }
  }
}

async function readSummary(value) {
  let summary = value
  if (value === "-") {
    summary = ""
    for await (const chunk of process.stdin) summary += chunk
  }
  const normalized = String(summary).trim()
  if (!normalized) throw new Error("summary is required")
  return normalized
}

async function publisherIdentity() {
  const paneId = CONFIG.environment.HERDR_PANE_ID
  if (paneId) {
    let stdout
    try {
      ({ stdout } = await execFileAsync(CONFIG.environment.HERDR_BIN_PATH, ["agent", "get", paneId], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
        env: CONFIG.environment,
      }))
    } catch (error) {
      throw new Error(error.stderr?.trim() || "could not identify HERDR_PANE_ID with Herdr")
    }
    let parsed
    try { parsed = JSON.parse(stdout) }
    catch { throw new Error("Herdr agent get returned invalid JSON") }
    const result = parsed?.result
    const agent = result?.agent || result?.result?.agent
      || (Array.isArray(result?.agents) ? result.agents.find((candidate) => (candidate.pane_id || candidate.paneId) === paneId) : null)
      || parsed?.agent || result || parsed
    const name = agent?.name || agent?.agent_name
    if (!name) throw new Error("Herdr agent get did not return an agent name")
    if ((agent.pane_id || agent.paneId) && (agent.pane_id || agent.paneId) !== paneId) {
      throw new Error("Herdr agent get returned a different pane than HERDR_PANE_ID")
    }
    return {
      source_agent: name,
      agent_name: name,
      pane_id: paneId,
      task_label: agent.task_label || agent.tokens?.task_label || null,
    }
  }

  const name = String(CONFIG.environment.PUBLISH_AGENT || "").trim()
  if (!IDENTITY.test(name)) throw new Error("set HERDR_PANE_ID in Herdr or PUBLISH_AGENT outside Herdr")
  return { source_agent: name, agent_name: name, pane_id: null, task_label: null }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2))
  const summary = await readSummary(parsed.summary)
  parsed.summary = summary
  validateCommand(parsed)

  // A queued task is ready for the task master, so its approved contract must exist.
  const queuedTask = parsed.itemType === "task" && parsed.status === "queued"
  if (queuedTask) {
    if (!TASK_ID.test(parsed.itemId)) throw new Error("task id must be a tracker id")
    await access(join(REPO_ROOT, "tasks", parsed.itemId, "contract.md"))
      .catch(() => { throw new Error(`queued needs an approved contract at tasks/${parsed.itemId}/contract.md`) })
  }

  const identity = await publisherIdentity()
  const eventType = parsed.options.done ? "work_completed" : parsed.itemType === "ask" ? "ask" : "progress"
  // Asks, blockers and queued tasks wake their master now instead of on the next watcher cycle.
  const notifyEligible = eventType === "ask" || (eventType === "progress" && (parsed.status === "blocked" || queuedTask))
  const shouldNotify = notifyEligible && parsed.options.notify !== false
  const summaryText = parsed.status === "blocked" && !/^blocked:/i.test(summary)
    ? `BLOCKED: ${summary}`
    : summary
  if (summaryText.length > 300) throw new Error("summary exceeds 300 characters after the BLOCKED prefix")

  const event = await appendProgressEvent({
    event_type: eventType,
    item_type: parsed.itemType,
    work_type: parsed.itemType,
    item_id: parsed.itemId,
    work_id: parsed.itemId,
    source_agent: identity.source_agent,
    agent_name: identity.agent_name,
    pane_id: identity.pane_id,
    status: parsed.status,
    summary: summaryText,
    ...(parsed.itemType === "ask" && eventType === "ask"
      ? { title: parsed.options.title || summary, assigned_agent: "task-master" }
      : parsed.options.title ? { title: parsed.options.title } : identity.task_label ? { title: identity.task_label } : {}),
    ...(parsed.options.waitingOn ? { waiting_on: parsed.options.waitingOn } : {}),
    changed_files: parsed.options.files,
    checks: parsed.options.checks,
    source: notifyEligible && !shouldNotify ? "publish-no-notify" : "publish",
  }, { eventPath: EVENT_PATH })

  let notifyError = null
  if (shouldNotify) {
    try {
      await execFileAsync(process.execPath, [HELPER_WAKE_SCRIPT, "--once"], {
        cwd: REPO_ROOT,
        env: { ...CONFIG.environment, QA_DASHBOARD_ROOT: REPO_ROOT, QA_DASHBOARD_WAKE_EVENT_ID: event.event_id },
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 2 * 1024 * 1024,
      })
    } catch (error) {
      notifyError = String(error.stderr || error.message || "helper wake failed").trim().replace(/[\r\n]+/g, " ").slice(0, 240)
    }
  }
  process.stdout.write(`${JSON.stringify({ event_id: event.event_id, event_type: event.event_type, notified: shouldNotify, ...(notifyError ? { notify_error: notifyError } : {}) })}\n`)
}

main().catch((error) => {
  process.stderr.write(`${String(error.message || error).replace(/[\r\n]+/g, " ")}\n`)
  process.exitCode = 1
})
