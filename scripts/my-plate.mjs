#!/usr/bin/env node

import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveRepoRoot } from "../src/repo-root.mjs"

const TASK_STATUSES = new Set(["working", "ready_for_review", "approved"])
const ACTIVE_CHORE_STATUSES = new Set([
  "assigned", "in_progress", "needs_review", "changes_requested", "reviewed", "blocked", "review",
])
const MAX_BULLETS = 5

function scalar(text, key) {
  const line = String(text).split(/\r?\n/).find((candidate) => new RegExp(`^${key}:`).test(candidate))
  if (!line) return null
  let value = line.slice(key.length + 1).trim()
  if (!value || value === "null" || value === "~") return null
  if (value.startsWith('"')) {
    try { return JSON.parse(value) } catch { return null }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  return value.replace(/\s+#.*$/, "").trim() || null
}

function displayText(value, fallback) {
  const text = String(value || fallback || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()
  return text.slice(0, 120).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function choreTitle(slug) {
  return slug.replace(/-/g, " ")
}

async function directories(path) {
  try {
    return (await readdir(path, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right))
  } catch (error) {
    if (error.code === "ENOENT") return []
    throw error
  }
}

async function taskItems(repoRoot) {
  const items = []
  for (const id of await directories(join(repoRoot, "tasks"))) {
    let text
    try { text = await readFile(join(repoRoot, "tasks", id, "task.yaml"), "utf8") }
    catch (error) { if (error.code === "ENOENT") continue; throw error }
    const status = scalar(text, "status")
    if (!TASK_STATUSES.has(status)) continue
    const title = displayText(scalar(text, "title"), id)
    const bullet = status === "approved"
      ? `• I finished ${title}; it is waiting for a PR.`
      : status === "ready_for_review"
        ? `• I am on the process to open the PR for ${title}.`
        : `• I am working on ${title}.`
    items.push({ priority: status === "approved" ? 0 : status === "ready_for_review" ? 1 : 2, sort: id, bullet })
  }
  return items
}

async function choreItems(repoRoot) {
  const items = []
  const wip = join(repoRoot, "chores", "wip")
  for (const slug of await directories(wip)) {
    let text
    try { text = await readFile(join(wip, slug, "chore.yaml"), "utf8") }
    catch (error) { if (error.code === "ENOENT") continue; throw error }
    const status = scalar(text, "status")
    if (status === "queued") {
      items.push({
        priority: 4,
        sort: `${scalar(text, "created_at") || "9999"}:${slug}`,
        bullet: `• Next, I will work on ${displayText(choreTitle(slug))}.`,
      })
      continue
    }
    if (!ACTIVE_CHORE_STATUSES.has(status)) continue
    const title = displayText(choreTitle(slug))
    const bullet = status === "changes_requested"
      ? `• I am updating ${title} after review.`
      : status === "blocked"
        ? `• I have ${title} blocked.`
        : ["needs_review", "reviewed", "review"].includes(status)
          ? `• I finished ${title}; it is in review.`
          : `• I am working on ${title}.`
    items.push({
      priority: 3,
      sort: `${scalar(text, "created_at") || "9999"}:${slug}`,
      bullet,
    })
  }
  return items
}

export async function buildMyPlate(repoRoot) {
  const items = [...await taskItems(repoRoot), ...await choreItems(repoRoot)]
    .sort((left, right) => left.priority - right.priority || left.sort.localeCompare(right.sort))
    .slice(0, MAX_BULLETS)
  const bullets = items.map((item) => item.bullet)
  return { bullets: bullets.length ? bullets : ["• I have no active items or chores queued."] }
}

function usage() {
  return "Usage: scripts/my-plate.mjs [--json]"
}

async function main(argv = process.argv.slice(2)) {
  const json = argv.length === 1 && argv[0] === "--json"
  if (argv.length && !json) throw new Error(usage())
  const repoRoot = resolveRepoRoot(import.meta.url)
  const result = await buildMyPlate(repoRoot)
  process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : `${result.bullets.join("\n")}\n`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${String(error.message || error).replace(/[\r\n]+/g, " ")}\n`)
    process.exitCode = 1
  })
}
