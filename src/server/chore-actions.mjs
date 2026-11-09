import { join } from "node:path"
import { cancelChoreAction, stopChoreAction } from "../chore-control.mjs"

function sendJson(response, status, body) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
  response.end(JSON.stringify(body))
}

export function createChoreActionHandler(services) {
  const {
    repoRoot,
    eventPath = join(repoRoot, "chores", "events.jsonl"),
    localDashboardOrigin,
    readJsonBody,
    validChoreSlug,
    isFinishedStatus,
    readProgressEvents,
    readChoreRecords,
    readTaskFolderStage,
    taskBoardStage,
    appendProgressEvent,
    currentChore,
    setChoreStatus,
    stopChoreWorker,
    herdrBin,
  } = services

  return async function handleChoreAction(request, response, url) {
    const path = url.pathname
    const method = request.method
    if (!["/api/progress/ack", "/api/chores/reorder", "/api/chores/cancel", "/api/chores/stop"].includes(path)) return false
    if (method !== "POST") return false
    if (!localDashboardOrigin(request)) {
      sendJson(response, 403, { error: "local dashboard origin required" })
      return true
    }

    if (path === "/api/progress/ack") {
      let payload
      try { payload = await readJsonBody(request) }
      catch (error) {
        sendJson(response, 400, { error: error.message || "invalid body" })
        return true
      }
      const workId = String(payload.work_id || "").trim()
      const workType = String(payload.work_type || "task")
      if (!workId || workId.length > 160 || !["task", "ask", "chore"].includes(workType)) {
        sendJson(response, 400, { error: "valid task, ask, or chore work_id required" })
        return true
      }
      if (workType === "chore" && !validChoreSlug(workId)) {
        sendJson(response, 400, { error: "valid chore slug required" })
        return true
      }

      const events = await readProgressEvents(eventPath)
      const existingAck = events.find((event) => event.event_type === "user_acknowledged"
        && event.source_agent === "user" && event.work_type === workType && String(event.work_id) === workId)
      if (existingAck) {
        sendJson(response, 200, { acknowledged: true, event_id: existingAck.event_id })
        return true
      }

      let finished = false
      let parentEvent
      if (workType === "task") {
        const taskEvents = [...events].reverse().filter((event) =>
          ["progress", "work_assigned"].includes(event.event_type)
          && (event.work_type || event.item_type) === "task"
          && String(event.work_id || event.item_id) === workId
        )
        const taskFolderStage = await readTaskFolderStage(repoRoot, workId)
        const progressEvent = taskEvents[0]?.event_type === "progress" ? taskEvents[0] : null
        const taskStage = taskFolderStage || taskBoardStage(progressEvent?.status)
        if (taskStage === "merge_ready") parentEvent = progressEvent || taskEvents[0]
        const assigned = events.some((event) =>
          event.event_type === "work_assigned"
          && (event.work_type || event.item_type) === "task"
          && String(event.work_id || event.item_id) === workId
          && ["@task", "agent-work-link"].includes(event.source)
          && event.assigned_agent
        )
        if (!assigned) {
          sendJson(response, 409, { error: "only an assigned finished task can be acknowledged" })
          return true
        }
        finished = taskStage === "merge_ready"
      } else if (workType === "ask") {
        const askEvent = [...events].reverse().find((event) => event.event_type === "ask" && String(event.item_id) === workId)
        const assignmentEvent = [...events].reverse().find((event) => event.event_type === "work_assigned"
          && (event.work_type || event.item_type) === "ask" && String(event.work_id || event.item_id) === workId)
        const progressEvent = [...events].reverse().find((event) => event.event_type === "progress"
          && (event.work_type || event.item_type) === "ask" && String(event.work_id || event.item_id) === workId)
        parentEvent = progressEvent || assignmentEvent || askEvent
        finished = Boolean(askEvent || assignmentEvent) && isFinishedStatus(parentEvent?.status)
      } else {
        const chore = await currentChore(workId)
        parentEvent = [...events].reverse().find((event) => event.event_type === "chore_status_changed"
          && event.item_type === "chore" && String(event.item_id) === workId && isFinishedStatus(event.status))
        finished = isFinishedStatus(chore?.status)
      }
      if (!finished) {
        sendJson(response, 409, { error: "only a finished task, ask, or chore can be dismissed" })
        return true
      }

      const ack = await appendProgressEvent({
        event_type: "user_acknowledged",
        item_type: workType,
        item_id: workId,
        work_type: workType,
        work_id: workId,
        source_agent: "user",
        parent_event_id: parentEvent?.event_id || null,
        status: "acknowledged",
        summary: `User dismissed finished ${workType}`,
      }, { eventPath })
      sendJson(response, 202, { acknowledged: true, event_id: ack.event_id })
      return true
    }

    let payload
    try { payload = await readJsonBody(request, path === "/api/chores/reorder" ? 65_536 : 2_048) }
    catch (error) {
      sendJson(response, 400, { error: error.message || "invalid body" })
      return true
    }
    if (path === "/api/chores/reorder") {
      const order = payload.queue_order
      if (!Array.isArray(order) || order.some((slug) => !validChoreSlug(slug)) || new Set(order).size !== order.length) {
        sendJson(response, 400, { error: "queue_order must contain unique chore slugs" })
        return true
      }
      const chores = await readChoreRecords(join(repoRoot, "chores", "wip"))
      const queued = chores.filter((chore) => chore.status === "queued").map((chore) => chore.slug).sort()
      if (queued.length !== order.length || queued.some((slug) => !order.includes(slug))) {
        sendJson(response, 409, { error: "queue changed; refresh before reordering" })
        return true
      }
      const event = await appendProgressEvent({
        event_type: "queue_reordered", item_type: "chore", item_id: "queue",
        source_agent: "task-master", source: "dashboard", title: "Queued chore order", queue_order: order,
      }, { eventPath })
      sendJson(response, 202, { event_id: event.event_id, queue_order: order })
      return true
    }

    if (!validChoreSlug(payload.slug)) {
      sendJson(response, 400, { error: "valid chore slug required" })
      return true
    }
    const chore = await currentChore(payload.slug)
    if (!chore) {
      sendJson(response, 404, { error: "chore not found" })
      return true
    }
    if (path === "/api/chores/cancel") {
      if (["done", "cancelled"].includes(chore.status)) {
        sendJson(response, 409, { error: `chore is already ${chore.status}` })
        return true
      }
      const result = await cancelChoreAction({
        chore,
        stopWorker: (slug, options) => stopChoreWorker({ slug, repoRoot, herdrBin, ...options }),
        setStatus: setChoreStatus,
      })
      sendJson(response, 202, result)
      return true
    }
    if (!["assigned", "in_progress"].includes(chore.status)) {
      sendJson(response, 409, { error: "only assigned or in-progress chores can be stopped" })
      return true
    }
    const result = await stopChoreAction({
      chore,
      stopWorker: (slug, options) => stopChoreWorker({ slug, repoRoot, herdrBin, ...options }),
      setStatus: setChoreStatus,
    })
    sendJson(response, 202, result)
    return true
  }
}
