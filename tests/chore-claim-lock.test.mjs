import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { promisify } from "node:util"
import { setChoreStatus, withChoreLock } from "../src/chore-status.mjs"
import { nextHelperAction } from "../src/helper-loop.mjs"
import { parseChoreRecord } from "../src/progress-board.mjs"

const execFileAsync = promisify(execFile)
const repoRoot = new URL("..", import.meta.url).pathname
const statusScript = join(repoRoot, "scripts", "set-chore-status.mjs")

async function withRoot(run) {
  const root = await mkdtemp(join(tmpdir(), "qa-claim-lock-"))
  try {
    await mkdir(join(root, "chores", "wip"), { recursive: true })
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function addChore(root, slug, status = "queued") {
  await mkdir(join(root, "chores", "wip", slug), { recursive: true })
  await writeFile(join(root, "chores", "wip", slug, "chore.yaml"), `kind: chore
created_at: "2026-10-27T01:00:00Z"
status: ${status}
blocked:
  waiting_on: null
request: Synthetic claim lock chore
`)
}

async function record(root, slug) {
  return parseChoreRecord(await readFile(join(root, "chores", "wip", slug, "chore.yaml"), "utf8"), slug)
}

async function statusEvents(root, slug) {
  const text = await readFile(join(root, "chores", "events.jsonl"), "utf8")
  return text.trim().split("\n").map((line) => JSON.parse(line))
    .filter((event) => event.event_type === "chore_status_changed" && event.item_id === slug)
}

test("two concurrent in-process claims of one queued chore: exactly one wins", async () => {
  await withRoot(async (root) => {
    await addChore(root, "race")
    const claim = (agent) => setChoreStatus({ repoRoot: root, slug: "race", status: "in_progress", agent, expect: "queued" })
    const results = await Promise.allSettled([claim("helper-a"), claim("helper-b")])
    const won = results.filter((result) => result.status === "fulfilled")
    const lost = results.filter((result) => result.status === "rejected")
    assert.equal(won.length, 1)
    assert.equal(lost.length, 1)
    assert.match(lost[0].reason.message, /is in_progress, expected queued/)

    const chore = await record(root, "race")
    assert.equal(chore.status, "in_progress")
    const events = await statusEvents(root, "race")
    assert.equal(events.length, 1)
    assert.equal(events[0].agent, won[0].value.agent)
    // No token lock file is left behind; the SQLite lock file may remain, unlocked.
    await assert.rejects(readFile(join(root, "chores", "wip", "race", ".lock")), /ENOENT/)
  })
})

test("two concurrent claims through the CLI script: one exits 0, one exits 1 with a clear reason", async () => {
  await withRoot(async (root) => {
    await addChore(root, "cli-race")
    const env = { ...process.env, QA_DASHBOARD_ROOT: root }
    const run = (agent) => execFileAsync(process.execPath,
      [statusScript, "cli-race", "in_progress", "--agent", agent, "--expect", "queued"], { env, encoding: "utf8" })
    const results = await Promise.allSettled([run("helper-a"), run("helper-b")])
    const ok = results.filter((result) => result.status === "fulfilled")
    const failed = results.filter((result) => result.status === "rejected")
    assert.equal(ok.length, 1)
    assert.equal(failed.length, 1)
    assert.match(failed[0].reason.stderr, /is in_progress, expected queued/)
    assert.equal((await record(root, "cli-race")).status, "in_progress")
    assert.equal((await statusEvents(root, "cli-race")).length, 1)
  })
})

test("expect refuses a change when the record moved, without --expect the transition rule still applies", async () => {
  await withRoot(async (root) => {
    await addChore(root, "moved", "in_progress")
    await assert.rejects(setChoreStatus({ repoRoot: root, slug: "moved", status: "in_progress", agent: "helper-b", expect: "queued" }),
      /chore moved is in_progress, expected queued/)
    await assert.rejects(setChoreStatus({ repoRoot: root, slug: "moved", status: "in_progress", agent: "helper-b" }),
      /transition not allowed: in_progress -> in_progress/)
    await assert.rejects(setChoreStatus({ repoRoot: root, slug: "moved", status: "needs_review", agent: "helper-b", expect: "nope" }),
      /invalid expected status/)
    assert.equal((await record(root, "moved")).status, "in_progress")
  })
})

test("a stale lock from a dead process is cleared; a live lock makes the caller wait, then fail", async () => {
  await withRoot(async (root) => {
    await addChore(root, "stale")
    const lockPath = join(root, "chores", "wip", "stale", ".lock")
    await writeFile(lockPath, "999999999")
    await withChoreLock(root, "stale", () => setChoreStatus({ repoRoot: root, slug: "stale", status: "in_progress", agent: "helper-a", expect: "queued" }), { strategy: "file" })
    assert.equal((await record(root, "stale")).status, "in_progress")

    await addChore(root, "held")
    const release = {}
    const holding = withChoreLock(root, "held", () => new Promise((resolve) => { release.now = resolve }), { strategy: "file" })
    await new Promise((resolve) => setTimeout(resolve, 20))
    // The holder is this live process, so a second caller cannot take the lock.
    await assert.rejects(withChoreLock(root, "held", async () => "second", { strategy: "file", attempts: 2, retryMs: 5 }), /is locked by pid/)
    release.now("first")
    assert.equal(await holding, "first")
    await assert.rejects(readFile(lockPath.replace("stale", "held")), /ENOENT/)
  })
})

test("helper-next claim command passes --expect queued", () => {
  const chore = parseChoreRecord(`kind: chore
created_at: "2026-10-27T01:00:00Z"
status: queued
blocked:
  waiting_on: null
request: Synthetic
`, "fresh")
  const next = nextHelperAction({ agentName: "helper-a", repoRoot: "/synthetic/qa-dashboard", chores: [chore], events: [] })
  assert.equal(next.action, "start")
  assert.match(next.commands.claim, /set-chore-status\.mjs fresh in_progress --agent helper-a --expect queued$/)
})

test("a lock file with no pid yet is reread, not deleted: the owner keeps it once its pid lands", async () => {
  await withRoot(async (root) => {
    await addChore(root, "empty-lock")
    const lockPath = join(root, "chores", "wip", "empty-lock", ".lock")
    // Simulate another process that opened the lock but has not written its pid yet.
    await writeFile(lockPath, "")
    const reads = []
    const claim = withChoreLock(root, "empty-lock", async () => "claimed", { strategy: "file", attempts: 6, retryMs: 10, emptyGrace: 3 })
    // After one retry the owner writes a live pid (this process): the claim must now wait and fail, never delete.
    await new Promise((resolve) => setTimeout(resolve, 15))
    reads.push(await readFile(lockPath, "utf8"))
    await writeFile(lockPath, String(process.pid))
    await assert.rejects(claim, /is locked by pid/)
    assert.equal(reads[0], "", "the empty lock was still there after the first retry")
    assert.equal(await readFile(lockPath, "utf8"), String(process.pid), "the live lock was not removed")
    await rm(lockPath, { force: true })

    // An empty lock whose owner never writes a pid is abandoned after the grace and cleared.
    await writeFile(lockPath, "")
    assert.equal(await withChoreLock(root, "empty-lock", async () => "recovered", { strategy: "file", attempts: 6, retryMs: 5, emptyGrace: 2 }), "recovered")
    await assert.rejects(readFile(lockPath), /ENOENT/)

    // An empty lock followed by a dead pid is cleared and the claim proceeds.
    await writeFile(lockPath, "")
    const dead = withChoreLock(root, "empty-lock", async () => "after-dead", { strategy: "file", attempts: 6, retryMs: 10, emptyGrace: 3 })
    await new Promise((resolve) => setTimeout(resolve, 15))
    await writeFile(lockPath, "999999999")
    assert.equal(await dead, "after-dead")
  })
})

test("two claimants on a stale lock never overlap and never delete each other's new lock", async () => {
  await withRoot(async (root) => {
    await addChore(root, "stale-race")
    const lockPath = join(root, "chores", "wip", "stale-race", ".lock")
    await writeFile(lockPath, "999999999")
    let inside = 0
    let maxInside = 0
    const critical = (name) => async () => {
      inside += 1
      maxInside = Math.max(maxInside, inside)
      // While inside, the lock must carry this process's token, never the dead pid.
      assert.ok((await readFile(lockPath, "utf8")).startsWith(`${process.pid}:`))
      await new Promise((resolve) => setTimeout(resolve, 30))
      inside -= 1
      return name
    }
    const results = await Promise.all([
      withChoreLock(root, "stale-race", critical("first"), { strategy: "file", attempts: 40, retryMs: 5 }),
      withChoreLock(root, "stale-race", critical("second"), { strategy: "file", attempts: 40, retryMs: 5 }),
    ])
    assert.deepEqual(results.sort(), ["first", "second"])
    assert.equal(maxInside, 1, "the critical sections never overlapped")
    await assert.rejects(readFile(lockPath), /ENOENT/)
    // No reclaim mutex left behind either.
    const { readdir } = await import("node:fs/promises")
    assert.deepEqual((await readdir(join(root, "chores", "wip", "stale-race"))).sort(), ["chore.yaml"])
  })
})

test("reviewer scenario: B saw a dead pid, C then takes the lock, B must wait and never remove C's lock", async () => {
  await withRoot(async (root) => {
    await addChore(root, "generation")
    const lockPath = join(root, "chores", "wip", "generation", ".lock")
    await writeFile(lockPath, "999999999")
    const order = []
    let releaseC
    let cStarted
    const cHeld = new Promise((resolve) => { cStarted = resolve })
    const cDone = new Promise((resolve) => { releaseC = resolve })
    let cPromise
    // B reads the dead pid, then (hook) C reclaims and takes the lock before B can act.
    const bPromise = withChoreLock(root, "generation", async () => {
      order.push("B")
      assert.ok((await readFile(lockPath, "utf8")).startsWith(`${process.pid}:`))
      return "B"
    }, {
      strategy: "file",
      attempts: 60,
      retryMs: 5,
      hooks: {
        afterStaleRead: async () => {
          if (cPromise) return
          cPromise = withChoreLock(root, "generation", async () => {
            order.push("C")
            cStarted()
            await cDone
            return "C"
          }, { strategy: "file", attempts: 60, retryMs: 5 })
          await cHeld
        },
      },
    })
    await cHeld
    // C holds a live lock now. Give B a few retries: it must still be waiting.
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.deepEqual(order, ["C"])
    assert.match(await readFile(lockPath, "utf8"), new RegExp(`^${process.pid}:`), "C's lock is intact")
    releaseC()
    assert.deepEqual([await cPromise, await bPromise], ["C", "B"])
    assert.deepEqual(order, ["C", "B"])
    await assert.rejects(readFile(lockPath), /ENOENT/)
    await assert.rejects(readFile(`${lockPath}.reclaim`), /ENOENT/)
  })
})

test("reclaim mutex generation: a newer reclaimer's mutex is restored, never deleted, when a stale read races it", async () => {
  await withRoot(async (root) => {
    await addChore(root, "mutex-gen")
    const dir = join(root, "chores", "wip", "mutex-gen")
    const lockPath = join(dir, ".lock")
    const reclaimPath = `${lockPath}.reclaim`
    await writeFile(lockPath, "999999999")
    await writeFile(reclaimPath, "999999998") // dead reclaimer's mutex
    let swapped = false
    const results = await withChoreLock(root, "mutex-gen", async () => "got-lock", {
      strategy: "file", attempts: 80, retryMs: 5,
      hooks: {
        // After the dead mutex was read, a newer live reclaimer replaces it.
        afterReclaimRead: async () => {
          if (swapped) return
          swapped = true
          await rm(reclaimPath, { force: true })
          await writeFile(reclaimPath, String(process.pid))
        },
      },
    }).then((value) => ({ value })).catch((error) => ({ error }))
    assert.ok(swapped, "the interleaving ran")
    // The live newer mutex must survive stale cleanup, restored after the
    // mistaken move-aside. Do not accept the lock claim as a substitute.
    assert.equal(existsSync(reclaimPath), true, "the newer mutex generation remains registered")
    assert.equal(await readFile(reclaimPath, "utf8"), String(process.pid))
    if (results.error) assert.match(results.error.message, /locked/)
    await rm(reclaimPath, { force: true })
    const { readdir } = await import("node:fs/promises")
    assert.deepEqual((await readdir(dir)).filter((name) => name.includes(".dead-")), [], "no moved-aside leftovers")
  })
})

test("an empty lock owner that writes after stale inspection keeps the same inode", async () => {
  await withRoot(async (root) => {
    await addChore(root, "empty-generation")
    const lockPath = join(root, "chores", "wip", "empty-generation", ".lock")
    await writeFile(lockPath, "")
    const original = await stat(lockPath)
    let wroteOwnerToken = false

    await assert.rejects(withChoreLock(root, "empty-generation", async () => "must not enter", {
      strategy: "file",
      attempts: 3,
      retryMs: 5,
      emptyGrace: 0,
      hooks: {
        afterLockReclaimRead: async () => {
          if (wroteOwnerToken) return
          wroteOwnerToken = true
          await writeFile(lockPath, `${process.pid}:owner-generation`)
        },
      },
    }), /is locked by pid/)

    assert.equal(wroteOwnerToken, true, "the owner token was written in the stale-read window")
    const current = await stat(lockPath)
    assert.equal(current.ino, original.ino, "the claimant restored the same lock inode")
    assert.equal(await readFile(lockPath, "utf8"), `${process.pid}:owner-generation`)
    const { readdir } = await import("node:fs/promises")
    assert.deepEqual((await readdir(join(root, "chores", "wip", "empty-generation"))).sort(), [".lock", "chore.yaml"])
  })
})
