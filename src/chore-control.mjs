import { join, resolve } from "node:path"
import { getConfig } from "./core/config.mjs"
import { isProtectedPane } from "./core/protected-pane.mjs"
import { choreOwner } from "./helper-loop.mjs"
import { readChoreRecords, readProgressEvents } from "./progress-board.mjs"
import { createHerdr } from "./herdr/herdr.mjs"


async function herdrCommand(herdrBin, args, repoRoot) {
  const result = await createHerdr({ bin: herdrBin, cwd: repoRoot }).raw(args)
  if (!result.ok) throw new Error(result.stderr?.trim() || result.error?.message || String(result.error))
  return { stdout: result.stdout, stderr: result.stderr }
}

export async function findChoreWorker({
  slug,
  repoRoot,
  herdrBin = getConfig().environment.HERDR_BIN_PATH,
  runHerdr = herdrCommand,
} = {}) {
  const root = resolve(repoRoot)
  const [events, chores] = await Promise.all([
    readProgressEvents(join(root, "chores", "events.jsonl")),
    readChoreRecords(join(root, "chores", "wip")),
  ])
  const chore = chores.find((record) => record.slug === slug)
  if (!chore) throw new Error(`chore not found: ${slug}`)
  const owner = choreOwner(events, slug)
  if (!owner) return null

  const listed = await runHerdr(herdrBin, ["agent", "list"], root)
  const parsed = JSON.parse(listed.stdout)
  const agents = parsed?.result?.agents ?? parsed?.agents ?? []
  const worker = agents.find((agent) => agent.name === owner)
  if (!worker || (worker.agent || worker.kind) !== "opencode") {
    throw new Error("Chore owner is not visible as an OpenCode worker in Herdr")
  }
  if (isProtectedPane(worker.pane_id)) throw new Error(`Refusing to stop protected pane ${worker.pane_id}`)

  const cwd = typeof worker.cwd === "string" && worker.cwd ? resolve(worker.cwd) : null
  const allowedCwds = new Set([root])
  if (chore.worktree) allowedCwds.add(resolve(chore.worktree))
  if (!cwd || !allowedCwds.has(cwd)) {
    throw new Error("Chore owner cwd is not the repo or its worktree")
  }
  return worker
}

export async function stopChoreWorker({
  slug,
  repoRoot,
  allowUnlinked = false,
  herdrBin = getConfig().environment.HERDR_BIN_PATH,
  runHerdr = herdrCommand,
} = {}) {
  const root = resolve(repoRoot)
  const worker = await findChoreWorker({ slug, repoRoot: root, herdrBin, runHerdr })
  if (!worker) {
    if (allowUnlinked) return null
    throw new Error("No visible Herdr worker is linked to this chore")
  }
  const status = worker.agent_status || worker.status || "unknown"
  if (status === "blocked" || status === "unknown") throw new Error(`Cannot safely stop a Herdr worker in ${status} state`)
  if (status === "working") await runHerdr(herdrBin, ["agent", "send-keys", worker.name, "ctrl+c"], root)
  return worker.name
}

export async function cancelChoreAction({ chore, stopWorker, setStatus }) {
  if (["assigned", "in_progress"].includes(chore.status)) {
    await stopWorker(chore.slug, { allowUnlinked: true })
  }
  return setStatus(chore.slug, "cancelled")
}

export async function stopChoreAction({ chore, stopWorker, setStatus }) {
  const agentName = await stopWorker(chore.slug)
  const result = await setStatus(chore.slug, "queued")
  return { ...result, agent: agentName, archived: false }
}
