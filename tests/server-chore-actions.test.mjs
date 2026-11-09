import assert from "node:assert/strict"
import { Readable } from "node:stream"
import test from "node:test"
import { createChoreActionHandler } from "../src/server/chore-actions.mjs"

function makeResponse() {
  return {
    status: null,
    body: null,
    writeHead(status) { this.status = status },
    end(body) { this.body = body },
  }
}

function makeRequest(path, payload) {
  const request = Readable.from([JSON.stringify(payload)])
  request.method = "POST"
  request.headers = { origin: "http://localhost:4317" }
  return { request, url: new URL(path, "http://127.0.0.1:4318") }
}

function services() {
  const calls = { stop: [], status: [] }
  const chore = { slug: "worktree-helper", status: "in_progress", worktree: "/worktrees/worktree-helper" }
  return {
    calls,
    chore,
    repoRoot: "/dashboard",
    herdrBin: "/fake/herdr",
    localDashboardOrigin: () => true,
    readJsonBody: async (request) => JSON.parse(await new Promise((resolve, reject) => {
      let body = ""
      request.on("data", (chunk) => { body += chunk })
      request.on("end", () => resolve(body))
      request.on("error", reject)
    })),
    validChoreSlug: (slug) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug),
    isFinishedStatus: (status) => ["done", "cancelled"].includes(status),
    currentChore: async (slug) => slug === chore.slug ? chore : null,
    readProgressEvents: async () => [],
    readChoreRecords: async () => [],
    readTaskFolderStage: async () => null,
    taskBoardStage: () => null,
    appendProgressEvent: async (event) => ({ ...event, event_id: "event-1" }),
    setChoreStatus: async (slug, status) => { calls.status.push({ slug, status }); return { slug, status } },
    stopChoreWorker: async ({ slug, repoRoot, herdrBin, allowUnlinked }) => {
      calls.stop.push({ slug, repoRoot, herdrBin, allowUnlinked, worktree: chore.worktree })
      return "chore-2"
    },
  }
}

test("stop route delegates a worktree helper stop and requeues the chore", async () => {
  const fake = services()
  const handler = createChoreActionHandler(fake)
  const { request, url } = makeRequest("/api/chores/stop", { slug: "worktree-helper" })
  const response = makeResponse()
  assert.equal(await handler(request, response, url), true)
  assert.equal(response.status, 202)
  assert.deepEqual(JSON.parse(response.body), { slug: "worktree-helper", status: "queued", agent: "chore-2", archived: false })
  assert.deepEqual(fake.calls.stop, [{
    slug: "worktree-helper", repoRoot: "/dashboard", herdrBin: "/fake/herdr", allowUnlinked: undefined,
    worktree: "/worktrees/worktree-helper",
  }])
  assert.deepEqual(fake.calls.status, [{ slug: "worktree-helper", status: "queued" }])
})

test("cancel route stops an in-progress worktree helper before cancelling", async () => {
  const fake = services()
  const handler = createChoreActionHandler(fake)
  const { request, url } = makeRequest("/api/chores/cancel", { slug: "worktree-helper" })
  const response = makeResponse()
  assert.equal(await handler(request, response, url), true)
  assert.equal(response.status, 202)
  assert.deepEqual(JSON.parse(response.body), { slug: "worktree-helper", status: "cancelled" })
  assert.equal(fake.calls.stop[0].worktree, "/worktrees/worktree-helper")
  assert.equal(fake.calls.stop[0].allowUnlinked, true)
  assert.deepEqual(fake.calls.status, [{ slug: "worktree-helper", status: "cancelled" }])
})
