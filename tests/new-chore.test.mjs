import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { parseChoreRecord } from "../src/core/chore-record.mjs"
import { newChore } from "../src/new-chore.mjs"

const repoRoot = new URL("..", import.meta.url).pathname
const script = join(repoRoot, "scripts", "new-chore.mjs")
const skeletonPath = join(repoRoot, "chores", "chore-skeleton.yaml")

async function withTempRoot(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-new-chore-test-"))
  try {
    await mkdir(join(root, "chores", "wip"), { recursive: true })
    await mkdir(join(root, "scripts"), { recursive: true })
    await mkdir(join(root, "config"), { recursive: true })
    await writeFile(join(root, "chores", "chore-skeleton.yaml"), await readFile(skeletonPath))
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function runNewChoreScript(root, args) {
  return execFileSync(script, args, {
    cwd: repoRoot,
    env: { ...process.env, QA_DASHBOARD_ROOT: root },
    encoding: "utf8",
    stdio: "pipe",
  })
}

async function runNewChore(root, args) {
  return newChore({
    args,
    repoRoot: root,
    startChore: async (slug) => {
      const directory = join(root, "chores", "wip", slug)
      try { await mkdir(directory) }
      catch (error) { if (error.code === "EEXIST") throw new Error("Chore already exists"); throw error }
      const createdAt = "2026-10-29T12:00:00Z"
      const skeleton = (await readFile(skeletonPath, "utf8")).replace("__CREATED_AT_UTC__", `"${createdAt}"`)
      await writeFile(join(directory, "chore.yaml"), skeleton)
      return directory
    },
  })
}

test("creates a queued chore with fallback handoff values and folded request text", async () => {
  await withTempRoot(async (root) => {
    const output = JSON.parse(runNewChoreScript(root, ["add-tests", "--request", "First line", "second: line\nthird line"]))
    const record = await readFile(join(root, "chores", "wip", "add-tests", "chore.yaml"), "utf8")

    assert.equal(output.chore_path, "chores/wip/add-tests/chore.yaml")
    assert.equal(output.profile, "opencode")
    assert.equal(output.model, "openai/gpt-6-luna")
    assert.match(output.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    assert.match(record, /^status: queued$/m)
    assert.match(record, new RegExp(`^created_at: "${output.created_at}"$`, "m"))
    assert.match(record, /^request: >-\n  First line second: line\n  third line$/m)
  })
})

test("uses profile and model from the handoff config", async () => {
  await withTempRoot(async (root) => {
    await writeFile(join(root, "config", "handoff.json"), JSON.stringify({
      profile: "opencode",
      model: "provider/exact-model",
      defaultAgentName: "worker",
      label: "Worker",
    }))

    const output = await runNewChore(root, ["configured", "--request", "Configured request"])
    const record = await readFile(join(root, "chores", "wip", "configured", "chore.yaml"), "utf8")
    assert.equal(output.profile, "opencode")
    assert.equal(output.model, "provider/exact-model")
    assert.match(record, /^profile: "opencode"$/m)
    assert.match(record, /^model: "provider\/exact-model"$/m)
  })
})

test("does not overwrite an existing chore folder", async () => {
  await withTempRoot(async (root) => {
    const directory = join(root, "chores", "wip", "keep-me")
    await mkdir(directory)
    const path = join(directory, "chore.yaml")
    await writeFile(path, "request: preserve this record\n")

    await assert.rejects(runNewChore(root, ["keep-me", "--request", "replacement"]), /Chore already exists/)
    assert.equal(await readFile(path, "utf8"), "request: preserve this record\n")
  })
})

test("rejects invalid requests before creating a chore", async () => {
  await withTempRoot(async (root) => {
    await assert.rejects(runNewChore(root, ["empty-request", "--request", "  "]), /Usage:/)
    await assert.rejects(runNewChore(root, ["missing-request"]), /Usage:/)
    assert.deepEqual(await readdir(join(root, "chores", "wip")), [])
  })
})

test("--depends is repeatable, writes depends_on, and rejects a self dependency", async () => {
  await withTempRoot(async (root) => {
    const output = await runNewChore(root, ["wake-briefings", "--depends", "router-idle-events", "--depends", "agent-seats", "--depends", "router-idle-events", "--request", "Brief wake"])
    const record = await readFile(join(root, "chores", "wip", "wake-briefings", "chore.yaml"), "utf8")

    assert.deepEqual(output.depends_on, ["router-idle-events", "agent-seats"])
    assert.match(record, /^depends_on: \["router-idle-events","agent-seats"\]\nrequest: >-$/m)
    assert.deepEqual(parseChoreRecord(record, "wake-briefings").depends_on, ["router-idle-events", "agent-seats"])
    await assert.rejects(runNewChore(root, ["self-loop", "--depends", "self-loop", "--request", "x"]), /Usage:/)
    await assert.rejects(runNewChore(root, ["no-slug", "--depends", "Bad Slug", "--request", "x"]), /Usage:/)
  })
})

test("a chore without --depends writes an empty depends_on list", async () => {
  await withTempRoot(async (root) => {
    const output = await runNewChore(root, ["plain-chore", "--request", "No deps"])
    assert.deepEqual(output.depends_on, [])
    assert.deepEqual(parseChoreRecord(await readFile(join(root, "chores", "wip", "plain-chore", "chore.yaml"), "utf8"), "plain-chore").depends_on, [])
  })
})

test("new records carry the helper policy fields, with defaults and task master overrides", async () => {
  await withTempRoot(async (root) => {
    await runNewChore(root, ["policy-default", "--request", "Default policy"])
    const defaults = parseChoreRecord(await readFile(join(root, "chores", "wip", "policy-default", "chore.yaml"), "utf8"), "policy-default")
    assert.deepEqual(defaults.allowed_profiles, ["opencode", "claude-team", "claude-enterprise"])
    assert.equal(defaults.review_policy, "doc-only findings do not block")
    assert.equal(defaults.addendum, "")
    assert.equal(defaults.review_tier, "normal")

    await runNewChore(root, ["policy-set", "--profiles", "opencode,claude-team", "--review-policy", "strict", "--addendum", "Use the hub route only", "--review-tier", "arch", "--request", "Custom policy"])
    const custom = parseChoreRecord(await readFile(join(root, "chores", "wip", "policy-set", "chore.yaml"), "utf8"), "policy-set")
    assert.deepEqual(custom.allowed_profiles, ["opencode", "claude-team"])
    assert.equal(custom.review_policy, "strict")
    assert.equal(custom.addendum, "Use the hub route only")
    assert.equal(custom.review_tier, "arch")
    await assert.rejects(runNewChore(root, ["bad-tier", "--review-tier", "other", "--request", "Invalid tier"]), /Usage:/)
  })
})
