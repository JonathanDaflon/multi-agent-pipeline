import { roleOf } from "./roles.mjs"
// The one reader and writer of chores/wip/<slug>/chore.yaml.
//
// The record is a small YAML subset: top-level `key: value` lines, one
// nested `blocked:` map with `waiting_on`, and `request` as a folded (`>-`)
// or literal (`|`) block. Edits are line-based so every line this module does
// not touch stays byte-for-byte the same, including fields it does not know.

import { randomUUID } from "node:crypto"
import { lstat, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

export const CHORE_RECORD_FILE = "chore.yaml"
const BLOCK_MARKERS = new Set([">-", ">", "|", "|-", "|+"])
const KEY_LINE = /^([a-zA-Z_][\w-]*):\s*(.*)$/
const CREATED_AT_PLACEHOLDER = "__CREATED_AT_UTC__"
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function chorePath(repoRoot, slug) {
  return join(repoRoot, "chores", "wip", slug, CHORE_RECORD_FILE)
}

// Read aliases: a record or caller may still say `assigned` (now in_progress) or
// `review` (now needs_review). Every read and every write uses the canonical name.
export const CHORE_STATUS_ALIASES = Object.freeze({ assigned: "in_progress", review: "needs_review" })

export function canonicalChoreStatus(status) {
  return Object.hasOwn(CHORE_STATUS_ALIASES, status) ? CHORE_STATUS_ALIASES[status] : status
}

function parseScalar(value) {
  if (value.startsWith('"')) {
    try { return JSON.parse(value) } catch {}
  }
  if (value.startsWith("'")) return value.slice(1, value.lastIndexOf("'"))
  if (value === "null" || value === "~") return null
  return value
}

// Index just past the continuation lines of the key at `index`: blank lines
// and indented lines belong to the block above them.
function blockEnd(lines, index) {
  let end = index + 1
  while (end < lines.length && (!lines[end].trim() || /^\s/.test(lines[end]))) end += 1
  return end
}

function valueAfter(lines, index) {
  const match = lines[index].match(KEY_LINE)
  if (!match) return ""
  const value = match[2].trim()
  if (!BLOCK_MARKERS.has(value)) return parseScalar(value)
  const block = lines.slice(index + 1, blockEnd(lines, index)).map((line) => line.trim())
  return value.startsWith(">") ? block.filter(Boolean).join(" ") : block.join("\n").trim()
}

// Parsed view of a record, with the fields the dashboard and scripts use.
export function parseChoreRecord(text, slug) {
  const lines = String(text).split(/\r?\n/)
  const fields = {}
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(KEY_LINE)
    if (match) fields[match[1]] = valueAfter(lines, index)
  }
  const request = String(fields.request || "").trim()
  const title = (request.split(/\r?\n/)[0] || slug).trim().slice(0, 160) || slug
  return {
    id: `chore:${slug}`,
    item_type: "chore",
    slug,
    source: "Chore",
    title,
    status: canonicalChoreStatus(String(fields.status || "unknown")),
    owner: fields.owner || null,
    agent: fields.agent || null,
    created_at: fields.created_at || null,
    last_update: fields.updated_at || fields.created_at || null,
    priority_override: fields.priority_override || null,
    worktree: fields.worktree || null,
    worktree_baseline: fields.worktree_baseline || null,
    worktree_mode: fields.worktree_mode || null,
    branch: fields.branch || null,
    // Set by a merge with main that left conflict markers: comma-separated files, and the tree it wrote.
    rebase_conflicts: fields.rebase_conflicts || null,
    rebase_tree: fields.rebase_tree || null,
    request,
    profile: fields.profile || null,
    model: fields.model || null,
    // A record that needs an OpenCode or Enterprise seat (tracker, Slack or task folders).
    profile_required: fields.profile_required === true
      || /^true$/i.test(String(fields.profile_required ?? "").replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim()),
    depends_on: dependsOnValue(fields.depends_on),
    allowed_profiles: allowedProfilesValue(fields.allowed_profiles),
    review_policy: fields.review_policy || DEFAULT_REVIEW_POLICY,
    addendum: fields.addendum || "",
    // arch chores go to the architecture seat; everything else is normal.
    review_tier: fields.review_tier === "arch" ? "arch" : "normal",
    waiting_on: roleOf(waitingOnValue(lines)),
  }
}

function waitingOnLine(lines) {
  const blockedIndex = lines.findIndex((line) => /^blocked:\s*$/.test(line))
  if (blockedIndex < 0) return { blockedIndex, fieldIndex: -1 }
  for (let index = blockedIndex + 1; index < blockEnd(lines, blockedIndex); index += 1) {
    if (/^\s+waiting_on:\s*/.test(lines[index])) return { blockedIndex, fieldIndex: index }
  }
  return { blockedIndex, fieldIndex: -1 }
}

function waitingOnValue(lines) {
  const { fieldIndex } = waitingOnLine(lines)
  if (fieldIndex < 0) return null
  return parseScalar(lines[fieldIndex].replace(/^\s+waiting_on:\s*/, "").trim())
}

// Raw top-level scalar: the unquoted value, or null when absent or empty.
export function fieldValue(text, key) {
  const lines = String(text).split(/\r?\n/)
  const index = lines.findIndex((line) => line.startsWith(`${key}:`))
  if (index < 0) return null
  const value = valueAfter(lines, index)
  return value === "" ? null : value
}

// `depends_on` is a flow list of chore slugs, for example ["agent-seats"]. Anything
// that is not a list of strings reads as no dependencies.
export function dependsOnValue(value) {
  if (Array.isArray(value)) return value.map(String)
  try {
    const parsed = JSON.parse(String(value ?? "[]"))
    return Array.isArray(parsed) ? parsed.map(String) : []
  } catch {
    return []
  }
}

// Helper policy the task master sets per chore. Records written before these
// fields existed read as the defaults.
export const DEFAULT_ALLOWED_PROFILES = Object.freeze(["opencode", "claude-team", "claude-enterprise"])
export const DEFAULT_REVIEW_POLICY = "doc-only findings do not block"

export function allowedProfilesValue(value) {
  if (Array.isArray(value)) return value.map(String)
  try {
    const parsed = JSON.parse(String(value ?? ""))
    return Array.isArray(parsed) ? parsed.map(String) : [...DEFAULT_ALLOWED_PROFILES]
  } catch {
    return [...DEFAULT_ALLOWED_PROFILES]
  }
}

// Slugs in `chore.depends_on` that are not done or cancelled. A slug with no
// record counts as not done.
export function unmetDependencies(chore, chores = []) {
  return dependsOnValue(chore.depends_on).filter((slug) => !["done", "cancelled"].includes(chores.find((item) => item.slug === slug)?.status))
}

// How each field is written. `status` stays bare so `^status: queued$` style
// checks keep working; `depends_on` is a JSON flow list; everything else is
// JSON-quoted; `request` is a folded block; null removes a top-level field and
// clears `waiting_on`.
function renderLines(key, value) {
  if (key === "request") {
    if (!String(value).trim()) return [`request: ""`]
    return [`request: >-`, ...String(value).split(/\r?\n/).map((line) => `  ${line}`)]
  }
  if (key === "status") return [`status: ${String(value)}`]
  if (key === "depends_on") return [`depends_on: ${JSON.stringify(dependsOnValue(value))}`]
  if (key === "allowed_profiles") return [`allowed_profiles: ${JSON.stringify(allowedProfilesValue(value))}`]
  return [`${key}: ${JSON.stringify(String(value))}`]
}

// Return the record text with `fields` applied. Keys: any top-level field,
// plus `waiting_on` which lives under `blocked:` (created when missing).
export function setFields(text, fields) {
  let lines = String(text).split(/\r?\n/)
  for (const [key, value] of Object.entries(fields)) {
    if (key === "waiting_on") {
      lines = setWaitingOn(lines, value)
      continue
    }
    const index = lines.findIndex((line) => line.startsWith(`${key}:`))
    const replacement = value == null ? [] : renderLines(key, value)
    if (index >= 0) lines.splice(index, blockEnd(lines, index) - index, ...replacement)
    else if (replacement.length) {
      // A new field goes above `request:` so the request stays the last field.
      const requestIndex = lines.findIndex((line) => line.startsWith("request:"))
      if (requestIndex >= 0) lines.splice(requestIndex, 0, ...replacement)
      else lines = [...trimTrailingBlank(lines), ...replacement]
    }
  }
  return `${trimTrailingBlank(lines).join("\n")}\n`
}

function setWaitingOn(lines, value) {
  const rendered = `  waiting_on: ${value == null ? "null" : JSON.stringify(String(value))}`
  const { blockedIndex, fieldIndex } = waitingOnLine(lines)
  if (fieldIndex >= 0) {
    lines[fieldIndex] = rendered
    return lines
  }
  if (blockedIndex >= 0) {
    lines.splice(blockedIndex + 1, 0, rendered)
    return lines
  }
  return [...trimTrailingBlank(lines), "blocked:", rendered]
}

function trimTrailingBlank(lines) {
  const copy = [...lines]
  while (copy.length && !copy.at(-1).trim()) copy.pop()
  return copy
}

// The mode of an existing record, or the default for a record being created.
async function existingRecordMode(path) {
  try {
    return (await lstat(path)).mode & 0o777
  } catch (error) {
    if (error.code === "ENOENT") return 0o644
    throw error
  }
}

// Atomic write that keeps the file mode of the existing record.
export async function writeChoreRecord(path, text, { mode } = {}) {
  const fileMode = mode ?? (await existingRecordMode(path))
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`
  await writeFile(temporary, text, { mode: fileMode })
  await rename(temporary, path)
}

// The raw record text. The only place the file is read as text.
export async function readChoreRecordText(path) {
  return readFile(path, "utf8")
}

// Read, apply `fields`, write. Returns the text before and after.
export async function updateChoreRecord(path, fields) {
  const before = await readChoreRecordText(path)
  const after = setFields(before, fields)
  await writeChoreRecord(path, after)
  return { before, after }
}

export async function readChoreRecord(wipDirectory, slug) {
  try {
    return parseChoreRecord(await readFile(join(wipDirectory, slug, CHORE_RECORD_FILE), "utf8"), slug)
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw new Error(`Cannot read chore record ${slug}: ${error.message}`)
  }
}

export async function readChoreRecords(wipDirectory) {
  const entries = await readdir(wipDirectory, { withFileTypes: true })
  const records = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue
    const record = await readChoreRecord(wipDirectory, entry.name)
    if (record) records.push(record)
  }
  return records
}

// A new record from the skeleton: the request as a folded block, the
// handoff profile and model, and the UTC creation time (stamped here when
// the skeleton still carries its placeholder).
export function renderNewRecord(skeleton, { request = "", profile = "", model = "", createdAt = new Date() }) {
  const stamp = typeof createdAt === "string" ? createdAt : createdAt.toISOString().replace(/\.\d{3}Z$/, "Z")
  let text = String(skeleton).replace(`created_at: ${CREATED_AT_PLACEHOLDER}`, `created_at: ${JSON.stringify(stamp)}`)
  for (const key of ["request", "profile", "model"]) {
    const count = text.split("\n").filter((line) => line.startsWith(`${key}:`)).length
    if (count !== 1) throw new Error(`Chore skeleton must contain one top-level ${key} field`)
  }
  text = setFields(text, { request, profile, model })
  if (!/^status: queued$/m.test(text)) throw new Error("Chore skeleton must start in queued status")
  if (!/^created_at: "[^"\r\n]+"$/m.test(text)) throw new Error("Chore skeleton must include its created_at timestamp")
  return text
}

// Create chores/wip/<slug>/chore.yaml from the skeleton, atomically: the
// record is written in a staging directory and renamed into place, so a
// half-written chore never exists and an existing chore is never replaced.
// With no request, profile, or model the record keeps the skeleton's empty
// values (what start-chore.sh produces).
export async function createChoreRecord({
  repoRoot, slug, request = "", profile = "", model = "", createdAt = new Date(),
  skeletonPath = join(repoRoot, "chores", "chore-skeleton.yaml"), fields = {},
}) {
  if (typeof slug !== "string" || slug.length > 64 || !SLUG.test(slug)) {
    throw new Error("Invalid chore slug: use lowercase letters, numbers, and internal hyphens")
  }
  const wip = join(repoRoot, "chores", "wip")
  const destination = join(wip, slug)
  const skeleton = await readFile(skeletonPath, "utf8")
  const text = setFields(renderNewRecord(skeleton, { request, profile, model, createdAt }), fields)
  try {
    await lstat(destination)
    throw new Error(`Chore already exists: ${destination}`)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  const stage = await mkdtemp(join(wip, `.chore-${slug}-`))
  try {
    await writeFile(join(stage, CHORE_RECORD_FILE), text, { mode: 0o644 })
    await rename(stage, destination)
  } catch (error) {
    await rm(stage, { recursive: true, force: true })
    if (error.code === "ENOTEMPTY" || error.code === "EEXIST") throw new Error(`Chore already exists: ${destination}`)
    throw error
  }
  return { slug, directory: destination, path: join(destination, CHORE_RECORD_FILE), created_at: fieldValue(text, "created_at"), text }
}

// The record API: the only entry points other modules use to read, write, and
// list chore records. `wipDirectory` is chores/wip.
export function read(wipDirectory, slug) {
  return readChoreRecord(wipDirectory, slug)
}

export function write(wipDirectory, slug, fields) {
  return updateChoreRecord(join(wipDirectory, slug, CHORE_RECORD_FILE), fields)
}

export function list(wipDirectory) {
  return readChoreRecords(wipDirectory)
}
