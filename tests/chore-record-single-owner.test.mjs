import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { join, relative } from "node:path"
import test from "node:test"

// src/core/chore-record.mjs is the only place that reads or edits a chore record's
// fields as text. Everything else calls its functions.
const repoRoot = new URL("..", import.meta.url).pathname
const RECORD_MODULE = "src/core/chore-record.mjs"

async function listFiles(dir) {
  const entries = await readdir(join(repoRoot, dir), { withFileTypes: true })
  const found = []
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...await listFiles(path))
    else if (/\.(mjs|sh)$/.test(entry.name)) found.push(path)
  }
  return found
}

const FORBIDDEN = Object.freeze([
  { name: "regex edit of a top-level record field", pattern: /\.replace\(\/\^[a-z_]+:/ },
  { name: "sed on a chore record", pattern: /\bsed\b[^\n]*chore\.yaml/ },
  { name: "parsing a raw record read", pattern: /parseChoreRecord\(\s*await readFile\(/ },
])

test("only the record module reads or edits chore record fields as text", async () => {
  const files = [...await listFiles("src"), ...await listFiles("scripts")]
    .filter((file) => file !== RECORD_MODULE)
  const violations = []
  for (const file of files) {
    const text = await readFile(join(repoRoot, file), "utf8")
    for (const rule of FORBIDDEN) {
      if (rule.pattern.test(text)) violations.push(`${relative(repoRoot, join(repoRoot, file))}: ${rule.name}`)
    }
  }
  assert.deepEqual(violations, [])
})

test("the status and worktree writers go through the record module", async () => {
  const status = await readFile(join(repoRoot, "src/chore-status.mjs"), "utf8")
  const worktrees = await readFile(join(repoRoot, "src/chore-worktrees.mjs"), "utf8")
  assert.match(status, /writeChoreRecord\(chorePath, updated\)/)
  assert.match(worktrees, /writeChoreRecord\(chorePath, updated\)/)
  assert.doesNotMatch(status, /atomicWrite\(chorePath/)
  assert.doesNotMatch(worktrees, /setTopLevelFields/)
})

test("the chore setup script stamps created_at through the module, not sed", async () => {
  const script = await readFile(join(repoRoot, "scripts/start-chore.sh"), "utf8")
  assert.doesNotMatch(script, /\bsed\b/)
  assert.match(script, /stamp-chore-created-at\.mjs/)
  const stamp = await readFile(join(repoRoot, "scripts/stamp-chore-created-at.mjs"), "utf8")
  assert.match(stamp, /from "\.\.\/src\/core\/chore-record\.mjs"/)
})
