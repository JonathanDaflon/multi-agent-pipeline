import { join } from "node:path"
import { localHostHeader } from "../local-host.mjs"
import { createChoreActionHandler } from "./chore-actions.mjs"

export function createApiHandler(services) {
  const { HOST, API_PORT, DASHBOARD_PORTS, APP_CONFIG, REPO_ROOT, readUsage, readHelperWakeStatus, getWorkday, getAgents, readProgressBoard, loadLayerWorld, layerHealth, readTaskFolders, readWatcher, readProgressEvents, linkPrsToTasks, routerStats, sourceFreshness, handleManagedWorkGet, handleManagedWorkDecision, withNamingFields, agentState, agentProfile, recordedAgentProfile, seatRoster, SEATS, AGENT_ROLES, DASHBOARD_MASTER_AGENT_NAME, MASTER_PROFILE_ID, MASTER_PROFILE, agentContext, ensureDefaultAgent, defaultAgentPaneId, defaultAgentStartupAttempted, taskMasterStartupError, herdr, suggestStage, closePaneOnce, agentListCache, closeHerdrPane, notifyProgressChanged = () => {} } = services
  const handleChoreActions = createChoreActionHandler(services)
  function sendJson(response, status, value) { response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); response.end(JSON.stringify(value)) }
  async function readJsonBody(request, maxBytes = 2_048) { let body = ""; for await (const chunk of request) { body += chunk.toString("utf8"); if (body.length > maxBytes) throw new Error("request body too large") }; try { return JSON.parse(body || "{}") } catch { throw new Error("invalid JSON body") } }
  function localDashboardOrigin(request) { const origin=request.headers.origin; return !origin || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) }
return async function handleApiRequest(request, response) {
  const url = new URL(request.url || "/", `http://${HOST}:${API_PORT}`)
  try {
    if (!localHostHeader(request.headers.host, DASHBOARD_PORTS)) return sendJson(response, 403, { error: "local host required" })
    if (await handleChoreActions(request, response, url)) return
    if (request.method === "GET" && url.pathname === "/api/health") {
      return sendJson(response, 200, { ok: true, service: "qa-dashboard" })
    }
    if (request.method === "GET" && url.pathname === "/api/usage") {
      return sendJson(response, 200, await readUsage())
    }
    if (request.method === "GET" && url.pathname === "/api/helper-wake/status") {
      return sendJson(response, 200, await readHelperWakeStatus())
    }
    if (request.method === "GET" && url.pathname === "/api/progress") {
      const [snapshot, agentResult] = await Promise.all([
        getWorkday(),
        getAgents().then((agents) => ({ agents }), (error) => ({ agents: [], error: error.message || String(error) })),
      ])
      const progress = await readProgressBoard({
        repoRoot: REPO_ROOT,
        workday: snapshot.data,
        workdayError: snapshot.error,
        agents: agentResult.agents,
        agentError: agentResult.error,
      })
      if (url.searchParams.get("events") === "1") return sendJson(response, 200, progress)
      const { events: _events, ...slimProgress } = progress
      return sendJson(response, 200, slimProgress)
    }
    if (request.method === "GET" && url.pathname === "/api/layers") {
      try {
        const now = Date.now()
        const [work, task, workday, taskFolders, watcher, events] = await Promise.all([
          loadLayerWorld("work", { root: REPO_ROOT }).then((world) => layerHealth("work", world))
            .catch((error) => ({ status: "nodata", next_action: error.message })),
          loadLayerWorld("task", { root: REPO_ROOT, herdr }).then((world) => layerHealth("task", world))
            .catch((error) => ({ status: "nodata", next_action: error.message })),
          getWorkday(false),
          readTaskFolders(REPO_ROOT),
          readWatcher(),
          readProgressEvents(join(REPO_ROOT, "chores", "events.jsonl")),
        ])
        const { byTask } = linkPrsToTasks(workday.data?.pull_requests || [], taskFolders.map((folder) => folder.task_id))
        const prLinks = taskFolders.map((folder) => {
          const linked = byTask.get(folder.task_id.toLowerCase()) || []
          const { suggested, mismatch } = suggestStage(folder.status, linked)
          return { task_id: folder.task_id, status: folder.status, prs: linked.map(({ number, state, url }) => ({ number, state, url })), suggested, mismatch }
        })
        const workdayAt = workday.at ? new Date(workday.at).toISOString() : null
        const sources = [
          sourceFreshness({
            name: "workday", interval_ms: 60_000, last_ok_at: workday.data ? workdayAt : null,
            last_error: workday.error || null, last_error_at: workday.error ? workdayAt : null,
            counts: workday.data ? { prs: (workday.data.pull_requests || []).length } : null,
          }, now),
          sourceFreshness({
            name: "watcher", interval_ms: 60_000, last_ok_at: watcher.last_cycle_at,
            last_error: watcher.alive ? null : "watcher not running", last_error_at: watcher.alive ? null : new Date(now).toISOString(),
          }, now),
        ]
        return sendJson(response, 200, {
          generated_at: new Date(now).toISOString(),
          work, task, sources,
          router: routerStats(events, watcher.log, now),
          watcher: {
            alive: watcher.alive, pending: watcher.pending,
            last_cycle_age_seconds: watcher.last_cycle_at ? Math.round((now - new Date(watcher.last_cycle_at).getTime()) / 1000) : null,
          },
          pr_links: prLinks,
        })
      } catch (error) {
        return sendJson(response, 503, { error: error.message || "layers unavailable" })
      }
    }
    if (request.method === "GET" && url.pathname === "/api/managed-work") {
      if (request.headers["x-managed-work"] !== "card") return sendJson(response, 403, { error: "managed-work header required" })
      const result = await handleManagedWorkGet({ eventPath: join(REPO_ROOT, "chores", "events.jsonl") })
      return sendJson(response, result.status, result.body)
    }
    if (request.method === "POST" && url.pathname === "/api/managed-work/decision") {
      if (!localDashboardOrigin(request)) return sendJson(response, 403, { error: "local dashboard origin required" })
      let payload
      try { payload = await readJsonBody(request, 8_192) }
      catch (error) { return sendJson(response, 400, { ok: false, reason: error.message || "invalid body" }) }
      const result = await handleManagedWorkDecision(payload, {
        eventPath: join(REPO_ROOT, "chores", "events.jsonl"),
        onChanged: () => {
          services.notifyProgressChanged()
        },
      })
      return sendJson(response, result.status, result.body)
    }
    if (request.method === "GET" && url.pathname === "/api/agents") {
      const agents = await getAgents(url.searchParams.get("refresh") === "1")
      const agentEvents = await readProgressEvents(join(REPO_ROOT, "chores", "events.jsonl"))
      const contexts = new Map(await Promise.all(agents.map(async (agent) => [agent.pane_id, await agentContext(agent)])))
      const masterExists = agents.some((agent) => agent.name === DASHBOARD_MASTER_AGENT_NAME)
      if (masterExists) {
        services.defaultAgentStartupAttempted = false
        services.defaultAgentStartupError = undefined
        if (defaultAgentPaneId && !agents.some((agent) => agent.pane_id === defaultAgentPaneId)) services.defaultAgentPaneId = undefined
      } else if (!APP_CONFIG.settings.testApiOnly && !defaultAgentStartupAttempted) {
        void ensureDefaultAgent()
      }
      return sendJson(response, 200, {
        masterProfile: MASTER_PROFILE_ID,
        masterProfileLabel: MASTER_PROFILE.label,
        masterAgentKind: MASTER_PROFILE.kind,
        masterAgentName: DASHBOARD_MASTER_AGENT_NAME,
        agents: agents.map((agent) => ({
          paneId: agent.pane_id,
          name: agent.name,
          agent: agent.agent,
          cwd: agent.cwd || null,
          model: agent.model || agent.model_id || null,
          profile: agentProfile(agent) || recordedAgentProfile(agent, agentEvents)
            || (agent.name === DASHBOARD_MASTER_AGENT_NAME ? MASTER_PROFILE_ID : null),
          agent_state: agentState(agent.agent_status || agent.status),
          herdr_status: agent.agent_status || agent.status || "unknown",
          displayAgent: agent.display_agent || agent.agent || "Agent",
          terminalTitle: agent.terminal_title_stripped || agent.terminal_title || "",
          workspaceId: agent.workspace_id,
          tabId: agent.tab_id,
          focused: Boolean(agent.focused),
          agentSessionId: agent.agent_session?.value,
          agentSessionSource: agent.agent_session?.source,
          agentSessionKind: agent.agent_session?.kind,
          context: contexts.get(agent.pane_id) || null,
        })).filter((agent) => agent.paneId).map((agent) => withNamingFields(agent, AGENT_ROLES)),
        // Every seat, occupied or not: the sidebar shows seats, not processes.
        seats: seatRoster(agentEvents, agents, SEATS),
        preferredPaneId: services.defaultAgentPaneId,
        defaultAgentStartupError: services.defaultAgentStartupError,
        taskMasterStartupError,
      })
    }
    if (request.method === "POST" && url.pathname === "/api/agents/close") {
      if (!localDashboardOrigin(request)) return sendJson(response, 403, { error: "local dashboard origin required" })
      const payload = await readJsonBody(request)
      const paneId = typeof payload.paneId === "string" ? payload.paneId : ""
      if (!paneId || paneId.length > 256) return sendJson(response, 400, { error: "valid pane id required" })

      const closeResult = await closePaneOnce(paneId, async () => {
        const agents = await getAgents(true)
        if (!agents.some((agent) => agent.pane_id === paneId)) {
          // The user explicitly requested a close; do not recreate a default agent
          // if this pane became stale or was the last one in the meantime.
          defaultAgentStartupAttempted = true
          return { status: 404, body: { error: "That Herdr pane is no longer active." } }
        }

        const closeAttempt = await closeHerdrPane(paneId, (args) => herdr.raw(args))
        agentListCache.invalidate()
        if (!closeAttempt.closed) {
          const { result } = closeAttempt
          let remainingAgents
          try {
            remainingAgents = await getAgents(true)
          } catch {
            return {
              status: 502,
              body: { error: "Herdr reported a close failure and the pane state could not be verified." },
            }
          }
          if (!remainingAgents.some((agent) => agent.pane_id === paneId)) {
            defaultAgentStartupAttempted = true
            return { status: 404, body: { error: "That Herdr pane is no longer active." } }
          }
          return {
            status: 502,
            body: { error: result.stderr.trim() || result.error?.message || "Herdr could not close that pane." },
          }
        }

        defaultAgentStartupAttempted = true
        if (defaultAgentPaneId === paneId) defaultAgentPaneId = undefined
        return { status: 200, body: { closedPaneId: paneId } }
      })
      return sendJson(response, closeResult.status, closeResult.body)
    }
    if (request.method === "GET" && url.pathname === "/api/workday") {
      const snapshot = await getWorkday(url.searchParams.get("refresh") === "1")
      if (!snapshot.data) return sendJson(response, 503, { error: snapshot.error || "Workday inventory unavailable" })
      // Each PR carries the task folder it belongs to, when its title names one.
      const taskIds = (await readTaskFolders(REPO_ROOT)).map((folder) => folder.task_id)
      const { prs } = linkPrsToTasks(snapshot.data.pull_requests || [], taskIds)
      const taskIdByPr = new Map(prs.map((pr) => [`${pr.repository}#${pr.number}`, pr.task_id]))
      const pullRequests = (snapshot.data.pull_requests || []).map((pr) => ({ ...pr, task_id: taskIdByPr.get(`${pr.repository}#${pr.number}`) || null }))
      return sendJson(response, 200, { ...snapshot.data, pull_requests: pullRequests, error: snapshot.error })
    }
    return sendJson(response, 404, { error: "not found" })
  } catch (error) {
    return sendJson(response, 500, { error: error.message || String(error) })
  }
}
}
