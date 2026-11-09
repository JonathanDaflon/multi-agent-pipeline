import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readTaskFolders, readWatcher } from "../src/layer-world.mjs"

test("task folders expose only the status scalars and whether a contract exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-layer-world-"))
  try {
    await mkdir(join(root, "tasks", "86bcnr3er"), { recursive: true })
    await writeFile(join(root, "tasks", "86bcnr3er", "task.yaml"), "kind: task\nstatus: merged   # comment\nsecret: do not read\n")
    await writeFile(join(root, "tasks", "86bcnr3er", "tracker.snapshot.yaml"), 'status: "in review"\n')
    await writeFile(join(root, "tasks", "86bcnr3er", "contract.md"), "# contract\n")
    await mkdir(join(root, "tasks", "bad name!"), { recursive: true })
    assert.deepEqual(await readTaskFolders(root), [
      { task_id: "86bcnr3er", status: "merged", tracker_status: "in review", has_contract: true },
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("the watcher summary reads the pid, the last cycle and the pending pairs", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "qa-watcher-"))
  try {
    await writeFile(join(stateDir, "helper-wake.pid"), String(process.pid))
    await writeFile(join(stateDir, "helper-wake.log"), [
      JSON.stringify({ timestamp: "2026-10-28T12:00:00.000Z", event: "watcher_started" }),
      JSON.stringify({ timestamp: "2026-10-28T12:01:00.000Z", event: "router_delivery_sent", agent: "chore-1" }),
      JSON.stringify({ timestamp: "2026-10-28T12:02:00.000Z", event: "activity" }),
      "not json",
    ].join("\n"))
    await writeFile(join(stateDir, "helper-wake-router-state.json"), JSON.stringify({ pending: { a: {}, b: {} } }))
    const watcher = await readWatcher(stateDir)
    assert.equal(watcher.alive, true)
    assert.equal(watcher.last_cycle_at, "2026-10-28T12:02:00.000Z")
    assert.equal(watcher.pending, 2)
    assert.equal(watcher.log.length, 3)
    assert.deepEqual(await readWatcher(join(stateDir, "missing")), { pid: null, alive: false, last_cycle_at: null, log: [], pending: 0 })

    // The watcher writes pid, code version and start time on three lines.
    await writeFile(join(stateDir, "helper-wake.pid"), `${process.pid}\n1793227309818\n2026-10-29T15:14:08.688Z\n`)
    const multiline = await readWatcher(stateDir)
    assert.equal(multiline.pid, process.pid)
    assert.equal(multiline.alive, true)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})
