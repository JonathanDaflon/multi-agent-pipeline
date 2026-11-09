// Work layer: links between pull requests and task folders, data-source
// freshness, and router statistics. Pure functions; the server feeds them.

const TASK_REF = /#([0-9a-z]{7,12})\b/gi
const MERGED_STAGES = new Set(["merged", "published"])

// Task ids mentioned in a PR title or body as "#abc1234xy".
export function taskIdsFrom(text) {
  const ids = new Set()
  for (const match of String(text || "").matchAll(TASK_REF)) ids.add(match[1].toLowerCase())
  return [...ids]
}

function prState(pr) {
  const state = String(pr.state || "").toUpperCase()
  if (state === "MERGED") return "merged"
  if (state === "CLOSED") return "closed"
  return pr.isDraft ? "draft" : "open"
}

// Each PR gets task_id (the first known task id it mentions); each task gets its PRs.
export function linkPrsToTasks(pullRequests = [], taskIds = []) {
  const known = new Set(taskIds.map((id) => String(id).toLowerCase()))
  const byTask = new Map()
  const prs = pullRequests.map((pr) => {
    const mentioned = taskIdsFrom(`${pr.title || ""} ${pr.body || ""}`)
    const taskId = mentioned.find((id) => known.has(id)) || null
    const linked = {
      number: pr.number, repository: pr.repository, url: pr.url, title: pr.title,
      state: prState(pr), updated_at: pr.updatedAt || pr.updated_at || null, task_id: taskId,
    }
    if (taskId) byTask.set(taskId, [...(byTask.get(taskId) || []), linked])
    return linked
  })
  return { prs, byTask }
}

// The stage the PRs imply for a task, never below the recorded local status.
export function suggestStage(localStatus, prs = []) {
  const states = prs.map((pr) => pr.state)
  let suggested = null
  if (states.length && states.every((state) => state === "merged")) suggested = "merged"
  else if (states.some((state) => state === "open")) suggested = "pr_open"
  else if (states.some((state) => state === "draft")) suggested = "pr_open"
  const mismatch = Boolean(suggested) && (
    (suggested === "merged" && !MERGED_STAGES.has(localStatus))
    || (suggested === "pr_open" && ["working", "folder_review", "approved"].includes(localStatus)))
  return { suggested, mismatch }
}

// ok | stale | error | nodata for a polled source.
export function sourceFreshness(source, nowMs = Date.now()) {
  const lastOk = source.last_ok_at ? new Date(source.last_ok_at).getTime() : null
  const age = lastOk ? Math.max(0, Math.round((nowMs - lastOk) / 1000)) : null
  const budget = Math.round((source.interval_ms || 60_000) * 2.5 / 1000)
  let state = "nodata"
  if (source.last_error && (!lastOk || new Date(source.last_error_at || 0).getTime() >= lastOk)) state = "error"
  else if (lastOk) state = age > budget ? "stale" : "ok"
  return { name: source.name, state, age_seconds: age, error: state === "error" ? String(source.last_error).slice(0, 160) : null, counts: source.counts || null }
}

// Router deliveries in the last hour, from delivery_sent events and the wake log lines.
export function routerStats(events = [], wakeLog = [], nowMs = Date.now()) {
  const since = nowMs - 60 * 60_000
  const deliveries = events.filter((event) => event.event_type === "delivery_sent" && new Date(event.timestamp || 0).getTime() >= since)
  const routerLines = wakeLog.filter((line) => String(line.event || "").startsWith("router_") && new Date(line.timestamp || 0).getTime() >= since)
  const sent = routerLines.filter((line) => line.event === "router_delivery_sent")
  const failed = routerLines.filter((line) => line.event !== "router_delivery_sent")
  const last = sent.at(-1)?.timestamp || deliveries.at(-1)?.timestamp || null
  return { deliveries_last_hour: sent.length || deliveries.length, failures_last_hour: failed.length, last_delivery_at: last }
}
