import { Terminal } from "@xterm/xterm"
import { FitAddon } from "@xterm/addon-fit"
import { Unicode11Addon } from "@xterm/addon-unicode11"
import "@xterm/xterm/css/xterm.css"
import "./style.css"
import { progressCounts, progressCountsMarkup, progressItemPresentation, progressMetaMarkup, sortProgressItems, statusLabel } from "./progress-view.mjs"
import { agentPillText, agentRowModel, contextRowModel, workLinkFor } from "./agent-menu.mjs"
import { seatSections } from "./seat-sidebar.mjs"
import { initManagedWorkCard } from "./managed-work-card.mjs"
import { initGridResize } from "./grid-resize.mjs"
import { initObservabilityCard } from "./observability-card.mjs"

window.__qaDashboardBooted = true

const icons = {
  opencode: "/icons/openai.png",
  claude: "/icons/claude.png",
  codex: "/icons/openai.png",
}
const profileLabels = {
  opencode: "OpenCode",
  "claude-team": "Claude Team",
  "claude-enterprise": "Claude Enterprise",
  unknown: "Claude (profile unknown)",
}

const state = {
  agents: [],
  seats: [],
  selectedPaneId: null,
  lastHerdrFocusedPaneId: null,
  socket: null,
  workday: null,
  progress: null,
  terminalReady: false,
  cardOrder: [],
  cardOrderLocked: false,
  draggingCardId: null,
  masterAgentKey: "",
  closingPaneIds: new Set(),
}

const el = (id) => document.getElementById(id)
const agentSeatList = el("agent-seat-list")
const terminalStatus = el("terminal-status")
const terminalTargetName = el("terminal-target-name")
const terminalProfileBadge = el("terminal-profile-badge")
const terminalTargetSubtitle = el("terminal-target-subtitle")
const terminalTargetModel = el("terminal-target-model")
const terminalWorkBadge = el("terminal-work-badge")
const terminalWorkStatus = el("terminal-work-status")
terminalWorkBadge.addEventListener("click", () => focusProgressWork(terminalWorkBadge.dataset.workKey))
const appStatus = el("app-status")
const dashboardGrid = el("dashboard-grid")
const CARD_ORDER_KEY = "qa-dashboard.card-order.v1"
const CARD_ORDER_LOCK_KEY = "qa-dashboard.card-order-locked.v1"
const MASTER_AGENT_KEY = "qa-dashboard.master-agent.v1"
const TASK_MASTER_NAME = "task-master"
const DEFAULT_CARD_ORDER = ["terminal", "managed-work", "prs", "progress", "observability"]

try { state.masterAgentKey = localStorage.getItem(MASTER_AGENT_KEY) || "" } catch {}

const terminal = new Terminal({
  allowProposedApi: true,
  convertEol: true,
  cursorBlink: true,
  fontFamily: '"Fira Code", Menlo, "Apple Color Emoji", monospace',
  fontSize: 13,
  lineHeight: 1.15,
  // Herdr owns the scrollback; keeping a second xterm scrollback adds an overlay scrollbar.
  scrollback: 0,
  theme: {
    background: "#11131b",
    foreground: "#d8dee9",
    cursor: "#89b4fa",
    selectionBackground: "#45475a",
    black: "#181825",
    red: "#f38ba8",
    green: "#a6e3a1",
    yellow: "#f9e2af",
    blue: "#89b4fa",
    magenta: "#cba6f7",
    cyan: "#89dceb",
    white: "#cdd6f4",
    brightBlack: "#585b70",
    brightRed: "#f38ba8",
    brightGreen: "#a6e3a1",
    brightYellow: "#f9e2af",
    brightBlue: "#89b4fa",
    brightMagenta: "#cba6f7",
    brightCyan: "#89dceb",
    brightWhite: "#f5e0dc",
  },
})
const unicode11 = new Unicode11Addon()
terminal.loadAddon(unicode11)
terminal.unicode.activeVersion = "11"
const fit = new FitAddon()
terminal.loadAddon(fit)
terminal.open(el("terminal"))

function sendTerminalScroll(direction, lines, source = "wheel") {
  if (state.socket?.readyState !== WebSocket.OPEN || !state.terminalReady) return
  const agent = state.agents.find((item) => item.paneId === state.selectedPaneId)?.agent?.toLowerCase()
  const mode = agent === "opencode" ? "page-key" : source
  state.socket.send(JSON.stringify({ type: "scroll", direction, lines: mode === "page-key" ? 1 : lines, source: mode }))
}

el("terminal").addEventListener("wheel", (event) => {
  if (!state.terminalReady || Math.abs(event.deltaY) < Math.abs(event.deltaX)) return
  event.preventDefault()
  event.stopImmediatePropagation()
  const lineCount = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL
    ? Math.ceil(Math.abs(event.deltaY) / 40)
    : Math.ceil(Math.abs(event.deltaY))
  sendTerminalScroll(event.deltaY < 0 ? "up" : "down", Math.min(12, Math.max(1, lineCount)))
}, { capture: true, passive: false })

terminal.attachCustomKeyEventHandler((event) => {
  if (event.type === "keydown" && event.shiftKey && event.key === "Enter") {
    event.preventDefault()
    if (state.terminalReady && state.socket?.readyState === WebSocket.OPEN) {
      // CSI-u encodes Shift+Enter distinctly from Enter for Claude Code and other TUIs.
      state.socket.send(JSON.stringify({ type: "input", text: "\u001b[13;2u" }))
    }
    return false
  }
  return true
})

function cardElements() {
  return [...dashboardGrid.querySelectorAll("[data-card-id]")]
}

function persistCardOrder() {
  state.cardOrder = cardElements().map((card) => card.dataset.cardId)
  localStorage.setItem(CARD_ORDER_KEY, JSON.stringify(state.cardOrder))
}

function announceCardPosition(card) {
  const cards = cardElements()
  const index = cards.indexOf(card)
  const title = card.querySelector(".card-title")?.textContent?.trim() || "Card"
  el("card-order-announcement").textContent = `${title} moved to position ${index + 1} of ${cards.length}.`
}

function moveCard(card, destinationIndex) {
  if (state.cardOrderLocked) return
  const cards = cardElements()
  const sourceIndex = cards.indexOf(card)
  if (sourceIndex < 0 || destinationIndex < 0 || destinationIndex >= cards.length || sourceIndex === destinationIndex) return
  cards.splice(sourceIndex, 1)
  cards.splice(destinationIndex, 0, card)
  for (const item of cards) dashboardGrid.append(item)
  persistCardOrder()
  announceCardPosition(card)
}

function syncCardOrderLock() {
  const button = el("layout-lock-toggle")
  button.setAttribute("aria-pressed", String(state.cardOrderLocked))
  button.setAttribute("aria-label", state.cardOrderLocked ? "Unlock dashboard card positions" : "Lock dashboard card positions")
  button.title = state.cardOrderLocked ? "Dashboard card positions locked" : "Lock dashboard card positions"
  button.classList.toggle("locked", state.cardOrderLocked)
  button.innerHTML = state.cardOrderLocked
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 7.5-2"/></svg>'
  for (const handle of dashboardGrid.querySelectorAll("[data-card-move]")) {
    handle.draggable = !state.cardOrderLocked
    handle.disabled = state.cardOrderLocked
  }
}

function initializeCardOrder() {
  try {
    const saved = JSON.parse(localStorage.getItem(CARD_ORDER_KEY) || "null")
    const validSaved = Array.isArray(saved) ? saved.filter((id) => DEFAULT_CARD_ORDER.includes(id)) : []
    // A saved order from before Managed Work existed gets the new card right after the terminal,
    // so the terminal keeps the wide first column.
    if (validSaved.length && !validSaved.includes("managed-work")) {
      validSaved.splice(validSaved.includes("terminal") ? validSaved.indexOf("terminal") + 1 : 0, 0, "managed-work")
    }
    state.cardOrder = [...new Set([...validSaved, ...DEFAULT_CARD_ORDER])]
  } catch {
    state.cardOrder = [...DEFAULT_CARD_ORDER]
  }
  state.cardOrderLocked = localStorage.getItem(CARD_ORDER_LOCK_KEY) === "true"
  const cardsById = new Map(cardElements().map((card) => [card.dataset.cardId, card]))
  for (const id of state.cardOrder) {
    const card = cardsById.get(id)
    if (card) dashboardGrid.append(card)
  }

  for (const handle of dashboardGrid.querySelectorAll("[data-card-move]")) {
    const card = handle.closest("[data-card-id]")
    handle.addEventListener("keydown", (event) => {
      if (state.cardOrderLocked) return
      const delta = ["ArrowLeft", "ArrowUp"].includes(event.key) ? -1
        : ["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : 0
      if (!delta) return
      event.preventDefault()
      const index = cardElements().indexOf(card)
      moveCard(card, index + delta)
      handle.focus()
    })
    handle.addEventListener("dragstart", (event) => {
      if (state.cardOrderLocked) {
        event.preventDefault()
        return
      }
      state.draggingCardId = card.dataset.cardId
      event.dataTransfer?.setData("text/plain", card.dataset.cardId)
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "move"
      card.classList.add("dragging")
    })
    handle.addEventListener("dragend", () => {
      state.draggingCardId = null
      for (const item of cardElements()) item.classList.remove("dragging", "drop-target")
    })
  }

  for (const card of cardElements()) {
    card.addEventListener("dragover", (event) => {
      if (state.cardOrderLocked) return
      const draggedId = state.draggingCardId
      if (!draggedId || draggedId === card.dataset.cardId) return
      event.preventDefault()
      event.dataTransfer.dropEffect = "move"
      card.classList.add("drop-target")
    })
    card.addEventListener("dragleave", (event) => {
      if (!card.contains(event.relatedTarget)) card.classList.remove("drop-target")
    })
    card.addEventListener("drop", (event) => {
      if (state.cardOrderLocked) return
      event.preventDefault()
      const draggedId = event.dataTransfer?.getData("text/plain") || state.draggingCardId
      const draggedCard = cardElements().find((item) => item.dataset.cardId === draggedId)
      card.classList.remove("drop-target")
      if (!draggedCard || draggedCard === card) return
      const cards = cardElements()
      const destination = cards.indexOf(card) + (event.clientX >= card.getBoundingClientRect().left + card.getBoundingClientRect().width / 2 ? 1 : 0)
      const source = cards.indexOf(draggedCard)
      const adjustedDestination = destination > source ? destination - 1 : destination
      moveCard(draggedCard, adjustedDestination)
    })
  }
  syncCardOrderLock()
}

initializeCardOrder()

el("layout-lock-toggle").addEventListener("click", () => {
  state.cardOrderLocked = !state.cardOrderLocked
  localStorage.setItem(CARD_ORDER_LOCK_KEY, String(state.cardOrderLocked))
  syncCardOrderLock()
  el("card-order-announcement").textContent = state.cardOrderLocked
    ? "Dashboard card positions locked."
    : "Dashboard card positions unlocked."
})

function statusClass(status) {
  const value = String(status || "unknown").toLowerCase().replace(/[^a-z]+/g, "-")
  const stateClass = {
    "done": "done", "complete": "done", "completed": "done", "closed": "done",
    "cancelled": "done", "canceled": "done", "merge-ready": "done", "merged": "done", "published": "done",
    "needs-review": "review", "in-review": "review", "reviewed": "review", "folder-review": "review",
    "ci-checks": "review", "coderabbit": "review", "human-review": "review",
    "changes-requested": "changes-requested",
    "in-progress": "progress", "working": "progress", "approved": "progress", "pr-open": "progress", "ready": "progress", "running": "progress",
    "blocked": "blocked", "queued": "queued", "open": "open", "to-do": "open", "idle": "open", "assigned": "open",
    "draft": "open", "needs-triage": "open", "unknown": "open",
  }[value]
  return stateClass || value
}

function agentIdentity(agent) {
  if (agent.agentSessionId) {
    return `session:${agent.agentSessionSource || "herdr"}:${agent.agentSessionKind || "id"}:${agent.agentSessionId}`
  }
  return `pane:${agent.paneId}`
}

function isMasterAgent(agent) {
  return state.masterAgentKey === agentIdentity(agent) || state.masterAgentKey === `pane:${agent.paneId}`
}

function assignMasterAgent(agent) {
  if (!agent) return
  state.masterAgentKey = agentIdentity(agent)
  try { localStorage.setItem(MASTER_AGENT_KEY, state.masterAgentKey) } catch {}
}

function progressWorkForAgent(agent) {
  return state.progress?.agents?.find((item) => item.pane === agent.paneId || item.name === agent.name)
}

function createAgentProfileButton(agent, isMaster, seatRow = null) {
  const row = document.createElement("div")
  const linkedWork = progressWorkForAgent(agent)
  const contextRow = contextRowModel(agent.context)
  const displayName = seatRow
    ? agent.display || agent.displayAgent || seatRow.displayName || seatRow.seat
    : agent.display || agent.name || agent.displayAgent || ""
  const seatDotState = { blue: "active", grey: "idle", red: "waiting-for-you", neutral: "unknown" }[seatRow?.dot]
  const rowAgent = seatRow ? {
    ...agent,
    name: seatRow.seat,
    display: displayName,
    role: agent.role || seatRow.role,
    model: seatRow.model || agent.model,
    profile: seatRow.profile || agent.profile,
    agent_state: seatDotState || agent.agent_state,
  } : agent
  row.className = `agent-row ${seatRow ? "agent-seat-row" : ""} ${agent.paneId === state.selectedPaneId ? "selected" : ""} ${isMaster ? "master-agent-row" : ""} ${linkedWork?.assigned_work_key ? "has-agent-work" : ""} ${contextRow ? "has-context" : ""}`
  row.dataset.paneId = agent.paneId
  if (seatRow) row.dataset.seat = seatRow.seat
  const workTitle = linkedWork?.assigned_work_title || linkedWork?.assigned_work_id || "Linked work"
  const workId = linkedWork?.assigned_work_id || ""
  const workType = linkedWork?.assigned_work_type?.toUpperCase() || ""
  const agentTooltip = [
    ...(seatRow ? [`Seat: ${seatRow.seat}`, `Seat state: ${seatRow.tooltip}`] : []),
    `Pane: ${agent.paneId || "not reported"}`,
    `Status: ${agent.herdr_status || agent.status || "unknown"}`,
    `CWD: ${agent.cwd || "not reported"}`,
    `Profile: ${rowAgent.profile || "not reported"}`,
    `Model: ${rowAgent.model || "not reported"}`,
    ...(workType ? [`${workType}: ${workId}${workTitle && workTitle !== workId ? ` · ${workTitle}` : ""}`] : []),
  ].join("\n")
  const selectButton = document.createElement("button")
  selectButton.className = "agent-select-button"
  selectButton.type = "button"
  selectButton.title = agentTooltip
  const icon = icons[agent.agent] || "/icons/openai.png"
  const profileKey = profileLabels[rowAgent.profile] ? rowAgent.profile : rowAgent.agent === "claude" ? "unknown" : null
  const menuRow = agentRowModel(rowAgent, profileKey ? profileLabels[profileKey] : null)
  selectButton.innerHTML = `
    <img class="agent-icon" src="${icon}" alt="" />
    <span class="agent-info">
      <span class="agent-name-line"><i class="state-dot ${menuRow.dot.tone}" title="${escapeHtml(menuRow.dot.tooltip)}"></i><span class="agent-name" title="${escapeHtml(menuRow.title)}">${escapeHtml(menuRow.name)}</span></span>
    </span>
  `
  selectButton.addEventListener("click", () => selectAgent(agent.paneId))

  const closeButton = document.createElement("button")
  closeButton.className = "agent-close-button"
  closeButton.type = "button"
  closeButton.textContent = "×"
  const agentName = agent.name || agent.displayAgent || agent.agent || "agent"
  const sessionId = agent.agentSessionId || agent.paneId
  closeButton.setAttribute("aria-label", `Close ${agentName} session ${sessionId}`)
  closeButton.title = `Close ${agentName} session`
  closeButton.disabled = state.closingPaneIds.has(agent.paneId)
  closeButton.addEventListener("click", () => void closeAgentSession(agent))

  if (contextRow) {
    const fill = document.createElement("span")
    fill.className = `agent-context-fill context-${contextRow.level}`
    fill.style.width = contextRow.width
    row.append(fill)
  }
  row.append(selectButton)
  if (linkedWork?.assigned_work_key && linkedWork.assigned_work_type) {
    const workBadge = document.createElement("button")
    workBadge.className = "agent-work-badge"
    workBadge.type = "button"
    workBadge.textContent = workType
    workBadge.title = `${agentTooltip}\nWork: ${workType} ${workId}${workTitle && workTitle !== workId ? ` · ${workTitle}` : ""}`
    workBadge.setAttribute("aria-label", `Show ${workType.toLowerCase()} ${workTitle} in Progress`)
    workBadge.addEventListener("click", (event) => {
      event.stopPropagation()
      focusProgressWork(linkedWork.assigned_work_key)
    })
    row.append(workBadge)
  }
  row.append(closeButton)
  return row
}

function renderAgents() {
  const sections = seatSections(state.seats)
  agentSeatList.replaceChildren()
  for (const [index, section] of sections.entries()) {
    const isMaster = section.role === "work-manager" || section.role === "task-master"
    if (index) {
      const divider = document.createElement("div")
      divider.className = "agent-section-divider seat-section-divider"
      agentSeatList.append(divider)
    }
    const heading = document.createElement("div")
    heading.className = `agent-state-group seat-section seat-section-${section.role}`
    heading.innerHTML = `<span>${section.label}</span><span class="seat-count">${section.count}</span>`
    agentSeatList.append(heading)
    for (const row of section.rows) agentSeatList.append(renderSeatRow(row, isMaster))
  }
}

// An occupied seat reuses its agent's button (drag, tooltips, linked work). An
// empty or gone seat shows its id and state.
function renderSeatRow(row, isMaster) {
  const agent = row.paneId ? state.agents.find((candidate) => candidate.paneId === row.paneId) : null
  if (agent) return createAgentProfileButton(agent, isMaster, row)
  const element = document.createElement("div")
  element.className = `seat-row seat-${row.status}`
  element.dataset.seat = row.seat
  element.setAttribute("aria-label", row.tooltip)
  element.title = row.tooltip
  element.innerHTML = `<span class="seat-dot seat-dot-${row.dot}"></span><span class="seat-label">${escapeHtml(row.label)}</span><span class="seat-text">${escapeHtml(row.displayName || row.text || "")}</span>`
  return element
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char])
}

function pulseLinkedRow(element) {
  if (!element) return
  element.classList.remove("work-linked-highlight")
  void element.offsetWidth
  element.classList.add("work-linked-highlight")
  window.setTimeout(() => element.classList.remove("work-linked-highlight"), 1800)
}

function focusProgressWork(workKey) {
  if (!workKey) return
  const row = document.querySelector(`.progress-item[data-progress-id="${CSS.escape(workKey)}"]`)
  if (!row) return
  row.scrollIntoView({ behavior: "smooth", block: "center" })
  pulseLinkedRow(row)
}

function focusAgentWork(agentName) {
  const agent = state.agents.find((candidate) => candidate.name === agentName
    || candidate.paneId === agentName
    || `pane:${candidate.paneId}` === agentName)
  if (!agent) return
  selectAgent(agent.paneId)
  const row = document.querySelector(`.agent-row[data-pane-id="${CSS.escape(agent.paneId)}"]`)
  row?.scrollIntoView({ behavior: "smooth", block: "nearest" })
  pulseLinkedRow(row)
}

async function fetchJson(path) {
  const response = await fetch(path, { cache: "no-store" })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || `${response.status} ${response.statusText}`)
  return data
}

async function refreshWatcherHealth() {
  const indicator = document.getElementById("watcher-health")
  if (!indicator) return
  const dot = indicator.querySelector(".state-dot")
  try {
    const status = await fetchJson("/api/helper-wake/status")
    dot.className = `state-dot ${status.alive ? "working" : "blocked"}`
    indicator.title = [
      status.alive ? "Wake watcher running" : "Wake watcher stopped",
      status.lastCycleAt ? `Last cycle: ${status.lastCycleAt}` : "No completed cycle",
      status.lastError ? `Last error: ${status.lastError}` : "No recorded error",
    ].join(" · ")
    indicator.setAttribute("aria-label", status.alive ? "Wake watcher running" : "Wake watcher stopped")
  } catch (error) {
    dot.className = "state-dot blocked"
    indicator.title = `Wake watcher status unavailable: ${error.message}`
    indicator.setAttribute("aria-label", "Wake watcher status unavailable")
  }
}

async function refreshUsagePills() {
  const container = document.getElementById("usage-pills")
  if (!container) return
  try {
    const usage = await fetchJson("/api/usage")
    container.replaceChildren(...usage.owners.map((owner) => {
      const pill = document.createElement("span")
      pill.className = `usage-pill ${owner.state}`
      pill.title = owner.tooltip
      pill.setAttribute("aria-label", `${owner.owner}: ${owner.text}`)
      const name = document.createElement("span")
      name.className = "usage-pill-owner"
      name.textContent = owner.owner.replace("claude-", "")
      pill.append(name, ` ${owner.text}`)
      if (Number.isFinite(owner.remaining)) {
        // The bar shows the share of the limit still left, so it empties as the budget is used.
        const track = document.createElement("span")
        track.className = "usage-pill-track"
        const fill = document.createElement("span")
        fill.className = "usage-pill-fill"
        fill.style.width = `${owner.remaining}%`
        track.append(fill)
        pill.append(track)
      }
      return pill
    }))
  } catch (error) {
    container.replaceChildren()
    container.title = `Usage unavailable: ${error.message}`
  }
}

async function closeAgentSession(agent) {
  const agentName = agent.displayAgent || agent.agent || "agent"
  const sessionName = agent.agentSessionId ? `Herdr session ${agent.agentSessionId}` : `pane ${agent.paneId}`
  const confirmed = window.confirm(
    `Close ${agentName} (${sessionName})? This closes only this agent's Herdr pane; other panes remain open.`,
  )
  if (!confirmed) return

  state.closingPaneIds.add(agent.paneId)
  renderAgents()
  try {
    const response = await fetch("/api/agents/close", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paneId: agent.paneId }),
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || `${response.status} ${response.statusText}`)
    await refreshAgents(true)
  } catch (error) {
    await refreshAgents(true)
    window.alert(`Could not close ${agentName} (${sessionName}): ${error.message}`)
  } finally {
    state.closingPaneIds.delete(agent.paneId)
    renderAgents()
  }
}

async function refreshAgents(force = false) {
  try {
    const data = await fetchJson(`/api/agents${force ? "?refresh=1" : ""}`)
    state.agents = data.agents || []
    state.seats = data.seats || []
    const configuredMaster = (data.masterAgentName && state.agents.find((agent) => agent.name === data.masterAgentName))
      || (data.masterAgentKind ? state.agents.find((agent) => agent.agent === data.masterAgentKind) : null)
    if (configuredMaster) state.masterAgentKey = agentIdentity(configuredMaster)
    if (state.selectedPaneId && !state.agents.some((agent) => agent.paneId === state.selectedPaneId)) {
      closeSocket()
      state.selectedPaneId = null
      state.lastHerdrFocusedPaneId = null
      terminal.clear()
      terminalTargetName.textContent = "Select a Herdr agent"
      terminalProfileBadge.hidden = true
      terminalProfileBadge.textContent = ""
      terminalTargetSubtitle.textContent = ""
      terminalTargetModel.hidden = true
      terminalTargetModel.textContent = ""
      terminalWorkBadge.hidden = true
      terminalWorkBadge.textContent = ""
      terminalWorkStatus.hidden = true
      terminalWorkStatus.textContent = ""
      terminalStatus.textContent = "NOT ATTACHED"
      terminalStatus.className = "terminal-status offline"
    }
    const preferred = state.agents.find((agent) => agent.paneId === data.preferredPaneId)
    const focused = state.agents.find((agent) => agent.focused)
    const savedMaster = state.agents.find(isMasterAgent)
    if (savedMaster && state.masterAgentKey !== agentIdentity(savedMaster)) {
      assignMasterAgent(savedMaster)
    } else if (!savedMaster) {
      const masterCandidate = preferred
        || (!state.masterAgentKey && (state.agents.find((agent) => agent.agent === "opencode" && agent.focused)
          || state.agents.find((agent) => agent.agent === "opencode")))
      if (masterCandidate) assignMasterAgent(masterCandidate)
    }
    if (!state.selectedPaneId && preferred) {
      selectAgent(preferred.paneId)
    } else if (focused && state.lastHerdrFocusedPaneId !== focused.paneId) {
      state.lastHerdrFocusedPaneId = focused.paneId
      selectAgent(focused.paneId)
    } else if (!state.selectedPaneId && focused) {
      state.lastHerdrFocusedPaneId = focused.paneId
      selectAgent(focused.paneId)
    }
    renderAgents()
    appStatus.textContent = "HERDR CONNECTED"
    appStatus.className = "connection online"
    if (!state.agents.length && data.defaultAgentStartupError) {
      agentSeatList.innerHTML = `<div class="empty-row">Could not start ${escapeHtml(data.masterProfileLabel || "master agent")}: ${escapeHtml(data.defaultAgentStartupError)}</div>`
    }
  } catch (error) {
    appStatus.textContent = "HERDR UNAVAILABLE"
    appStatus.className = "connection offline"
    if (!state.agents.length) {
      agentSeatList.innerHTML = `<div class="empty-row">${escapeHtml(error.message)}</div>`
    }
  }
}

function closeSocket() {
  if (state.socket) {
    if (state.socket.readyState === WebSocket.OPEN) {
      state.socket.send(JSON.stringify({ type: "release" }))
    }
    state.socket.close()
    state.socket = null
  }
  state.terminalReady = false
}

function selectAgent(paneId) {
  const agent = state.agents.find((item) => item.paneId === paneId)
  if (!agent) return
  state.selectedPaneId = paneId
  terminalTargetName.textContent = agent.name || "unnamed agent"
  const modelName = agentPillText(agent, null)
  terminalTargetModel.hidden = !modelName
  terminalTargetModel.textContent = modelName
  terminalTargetSubtitle.textContent = agent.terminalTitle || "No terminal title reported"
  const profileKey = profileLabels[agent.profile] ? agent.profile : agent.agent === "claude" ? "unknown" : null
  const profileLabel = profileKey ? profileLabels[profileKey] : null
  terminalProfileBadge.hidden = !profileLabel
  terminalProfileBadge.textContent = profileLabel || ""
  terminalProfileBadge.className = profileLabel ? `profile-badge profile-${profileKey}` : "profile-badge"
  const work = workLinkFor(progressWorkForAgent(agent), state.progress?.items || [], state.progress?.chore_states)
  terminalWorkBadge.hidden = !work
  terminalWorkBadge.dataset.workKey = work?.key || ""
  terminalWorkBadge.textContent = work?.type || ""
  terminalWorkBadge.title = work
    ? `Work: ${work.type} ${work.label}\nClick to show it in Progress\nPane: ${agent.paneId || "not reported"}\nStatus: ${agent.herdr_status || agent.status || "unknown"}\nCWD: ${agent.cwd || "not reported"}\nModel: ${agent.model || "not reported"}`
    : ""
  terminalWorkStatus.hidden = !work
  terminalWorkStatus.className = `state-pill tone-${work?.tone || "open"}`
  if (work?.color) terminalWorkStatus.style.setProperty("--pill-tone", work.color)
  else terminalWorkStatus.style.removeProperty("--pill-tone")
  terminalWorkStatus.textContent = work?.status || ""
  terminalStatus.textContent = "CONNECTING"
  terminalStatus.className = "terminal-status connecting"
  renderAgents()
  closeSocket()
  terminal.clear()

  const protocol = location.protocol === "https:" ? "wss:" : "ws:"
  const socket = new WebSocket(`${protocol}//${location.host}/ws`)
  state.socket = socket
  socket.addEventListener("open", () => {
    fit.fit()
    terminal.focus()
    socket.send(JSON.stringify({
      type: "attach",
      paneId,
      cols: terminal.cols,
      rows: terminal.rows,
    }))
  })
  socket.addEventListener("message", (event) => {
    if (state.socket !== socket) return
    let message
    try { message = JSON.parse(event.data) } catch { return }
    if (message.type === "frame" && message.frame?.bytes) {
      const raw = atob(message.frame.bytes)
      const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0))
      terminal.write(bytes)
      state.terminalReady = true
      terminal.focus()
      terminalStatus.textContent = "LIVE TERMINAL"
      terminalStatus.className = "terminal-status online"
    } else if (message.type === "changed") {
      void managedWork.refresh()
      if (message.scope === "progress") {
        void refreshAgents()
        void refreshProgress()
      }
    } else if (message.type === "connecting") {
      terminalStatus.textContent = "ATTACHING"
    } else if (message.type === "error") {
      terminalStatus.textContent = "ATTACH FAILED"
      terminalStatus.className = "terminal-status offline"
      terminal.write(`\r\n\x1b[31m${message.message || "Herdr terminal attach failed"}\x1b[0m\r\n`)
    } else if (message.type === "closed" || message.type === "detached") {
      terminalStatus.textContent = "DETACHED"
      terminalStatus.className = "terminal-status offline"
    }
  })
  socket.addEventListener("close", () => {
    if (state.socket === socket) {
      state.terminalReady = false
      if (terminalStatus.textContent === "LIVE TERMINAL") terminalStatus.textContent = "DETACHED"
    }
  })
  socket.addEventListener("error", () => {
    if (state.socket === socket) {
      terminalStatus.textContent = "CONNECTION ERROR"
      terminalStatus.className = "terminal-status offline"
    }
  })
}

terminal.onData((text) => {
  if (state.socket?.readyState === WebSocket.OPEN && state.terminalReady) {
    state.socket.send(JSON.stringify({ type: "input", text }))
  }
})
terminal.onBinary((data) => {
  if (state.socket?.readyState === WebSocket.OPEN && state.terminalReady) {
    const bytes = Uint8Array.from(data, (char) => char.charCodeAt(0))
    let binary = ""
    for (const byte of bytes) binary += String.fromCharCode(byte)
    state.socket.send(JSON.stringify({ type: "binary-input", bytes: btoa(binary) }))
  }
})

const resizeObserver = new ResizeObserver(() => {
  try { fit.fit() } catch {}
  if (state.socket?.readyState === WebSocket.OPEN && state.terminalReady) {
    state.socket.send(JSON.stringify({ type: "resize", cols: terminal.cols, rows: terminal.rows }))
  }
})
resizeObserver.observe(el("terminal"))

function renderWorkday(data) {
  const prs = data.pull_requests || []
  el("pr-count").textContent = `${data.sources?.github?.count ?? prs.length} assigned`
  el("pr-list").innerHTML = prs.map((pr) => `
    <a class="data-row pr-row" href="${escapeHtml(pr.url || "#")}" target="_blank" rel="noreferrer">
      <span class="status-pill ${pr.isDraft ? "draft" : "open"}">${pr.isDraft ? "Draft" : "Open"}</span>
      <span class="data-title">${escapeHtml(pr.repository || "") }#${escapeHtml(pr.number || "")}</span>
    </a>
    <div class="data-meta">${escapeHtml(pr.title || "")}</div>
  `).join("") || '<div class="empty-row">No open assigned PRs</div>'
  if (data.error) {
    el("pr-source-note").textContent = data.error
    el("pr-source-note").classList.add("warning")
  } else {
    el("pr-source-note").textContent = `Updated ${new Date(data.generated_at).toLocaleTimeString()}`
    el("pr-source-note").classList.remove("warning")
  }
}

async function refreshWorkday() {
  try { renderWorkday(await fetchJson("/api/workday")) }
  catch (error) {
    el("pr-source-note").textContent = error.message
    el("pr-source-note").classList.add("warning")
  }
}

function displayTimestamp(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return "No update time"
  return new Date(value).toLocaleString([], { dateStyle: "short", timeStyle: "short" })
}

function progressWorkId(item) {
  const prefix = `${item.type}:`
  return String(item.id || "").startsWith(prefix) ? String(item.id).slice(prefix.length) : ""
}

function renderProgress(data) {
  const choreStates = data.chore_states || {}
  const items = sortProgressItems(data.items || [], choreStates)
  el("progress-count").innerHTML = progressCountsMarkup(progressCounts(items, choreStates), choreStates)
  const itemMarkup = items.map((item) => {
    const who = progressMetaMarkup(item, escapeHtml)
    const queuedChore = item.type === "chore" && item.status === "queued"
    const presentation = progressItemPresentation(item, choreStates)
    const choreColorStyle = item.type === "chore" && presentation.color
      ? ` style="--chore-state-color:${escapeHtml(presentation.color)}"`
      : ""
    const choreStatusClass = item.type === "chore" && choreStates.groups?.[item.status] ? "chore-state" : ""
    const statusClassName = choreStatusClass || statusClass(item.status)
    const workId = progressWorkId(item)
    const choreActions = !presentation.showChoreActions
      ? ""
      : `<button type="button" data-chore-action="stop" data-chore-slug="${escapeHtml(workId)}">Stop</button>
         <button type="button" data-chore-action="cancel" data-chore-slug="${escapeHtml(workId)}">Cancel</button>`
    const actionButtons = choreActions
      ? `<div class="progress-actions">${choreActions}</div>`
      : ""
    const pullRequests = (item.pull_requests || []).filter((pr) =>
      /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+\/?$/.test(String(pr.url || "")))
    const pullRequestMarkup = pullRequests.length
      ? `<div class="progress-pr-links">${pullRequests.map((pr) => `<a class="progress-pr-link" href="${escapeHtml(pr.url)}" target="_blank" rel="noreferrer">${escapeHtml(pr.title || pr.url)}</a><span class="status-pill ${statusClass(pr.state)}">${escapeHtml(pr.state || "unknown")}</span>`).join("")}</div>`
      : ""
    const dismissAttributes = presentation.dismissOnClick && workId
      ? `data-progress-ack-type="${escapeHtml(item.type)}" data-progress-ack-id="${escapeHtml(workId)}" tabindex="0" aria-label="Click to dismiss finished ${escapeHtml(item.type)} ${escapeHtml(item.title || workId)}"`
      : ""
    const statusAccent = presentation.statusAccent ? `status-accent-${presentation.statusAccent}` : ""
    return `
      <article class="progress-item ${queuedChore ? "queued-chore" : ""} ${presentation.dismissOnClick ? "dismissible-item" : ""} ${statusAccent}"${choreColorStyle} data-progress-id="${escapeHtml(item.id)}" ${dismissAttributes} ${queuedChore ? `data-chore-slug="${escapeHtml(workId)}" draggable="true"` : ""}>
        <div class="progress-heading"><span class="progress-source">${escapeHtml(item.source || item.type)}${item.priority_override ? " · user first" : ""}</span><span class="status-pill ${statusClassName}"${choreColorStyle}>${escapeHtml(statusLabel(item.status, choreStates, item.type))}</span></div>
        <div class="progress-title">${escapeHtml(item.title || "Untitled")}</div>
        <div class="data-meta">${who} · Updated ${escapeHtml(displayTimestamp(item.last_update))}</div>
        <div class="progress-summary">Progress: ${escapeHtml(item.progress || "No progress update")}</div>
        ${pullRequestMarkup}
        ${item.worktree ? `<div class="progress-worktree">Worktree: ${escapeHtml(item.worktree)}</div>` : ""}
        ${actionButtons}
      </article>
    `
  }).join("") || '<div class="empty-row">No tasks, asks, or chores</div>'
  const notificationMarkup = (data.notifications || []).map((notification) => `
    <div class="progress-notification" role="status">
      <strong>Needs attention</strong><span>${escapeHtml(notification.summary || "A chore needs attention")}</span>
    </div>
  `).join("")
  el("progress-list").innerHTML = notificationMarkup + itemMarkup

  const errors = data.errors || []
  const note = `Updated ${displayTimestamp(data.generated_at)}`
  el("progress-source-note").textContent = errors.length ? `${note} · ${errors.join("; ")}` : note
  el("progress-source-note").classList.toggle("warning", errors.length > 0)
}

async function refreshProgress() {
  try {
    state.progress = await fetchJson("/api/progress")
    renderProgress(state.progress)
    renderAgents()
  } catch (error) {
    el("progress-list").innerHTML = `<div class="empty-row warning">${escapeHtml(error.message)}</div>`
    el("progress-source-note").textContent = "Progress data unavailable"
    el("progress-source-note").classList.add("warning")
  }
}

async function postChoreAction(action, slug) {
  const message = action === "cancel"
    ? `Cancel ${slug}? The folder will stay in chores/wip.`
    : `Stop ${slug} and return it to the queue? The folder will not be archived.`
  if (!window.confirm(message)) return
  const button = document.querySelector(`[data-chore-action="${action}"][data-chore-slug="${CSS.escape(slug)}"]`)
  if (button) button.disabled = true
  try {
    const response = await fetch(`/api/chores/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug }),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || `Could not ${action} chore`)
    await refreshProgress()
  } catch (error) {
    el("progress-source-note").textContent = error.message
    el("progress-source-note").classList.add("warning")
    if (button) button.disabled = false
  }
}

async function acknowledgeProgressItem(workType, workId, row) {
  if (row?.getAttribute("aria-disabled") === "true") return
  row?.setAttribute("aria-disabled", "true")
  try {
    const response = await fetch("/api/progress/ack", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ work_type: workType, work_id: workId }),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || `Could not dismiss ${workType}`)
    await refreshProgress()
  } catch (error) {
    el("progress-source-note").textContent = error.message
    el("progress-source-note").classList.add("warning")
    row?.removeAttribute("aria-disabled")
  }
}

const progressList = el("progress-list")
progressList.addEventListener("click", (event) => {
  const button = event.target.closest("[data-chore-action]")
  if (button) {
    event.preventDefault()
    event.stopPropagation()
    void postChoreAction(button.dataset.choreAction, button.dataset.choreSlug)
    return
  }
  const agentLink = event.target.closest("[data-progress-agent]")
  if (agentLink) {
    focusAgentWork(agentLink.dataset.progressAgent)
    const linkedItem = agentLink.closest("[data-progress-ack-type]")
    if (linkedItem) void acknowledgeProgressItem(linkedItem.dataset.progressAckType, linkedItem.dataset.progressAckId, linkedItem)
    return
  }
  const acknowledgeCard = event.target.closest("[data-progress-ack-type]")
  if (acknowledgeCard) {
    void acknowledgeProgressItem(acknowledgeCard.dataset.progressAckType, acknowledgeCard.dataset.progressAckId, acknowledgeCard)
  }
})
progressList.addEventListener("keydown", (event) => {
  const card = event.target.closest("[data-progress-ack-type]")
  if (!card || event.target !== card || !["Enter", " "].includes(event.key)) return
  event.preventDefault()
  void acknowledgeProgressItem(card.dataset.progressAckType, card.dataset.progressAckId, card)
})
progressList.addEventListener("dragstart", (event) => {
  const item = event.target.closest(".queued-chore[data-chore-slug]")
  if (!item) return
  event.dataTransfer?.setData("text/chore-slug", item.dataset.choreSlug)
  if (event.dataTransfer) event.dataTransfer.effectAllowed = "move"
})
progressList.addEventListener("dragover", (event) => {
  if (event.target.closest(".queued-chore[data-chore-slug]")) event.preventDefault()
})
progressList.addEventListener("drop", async (event) => {
  const target = event.target.closest(".queued-chore[data-chore-slug]")
  const source = event.dataTransfer?.getData("text/chore-slug")
  if (!target || !source || source === target.dataset.choreSlug) return
  event.preventDefault()
  event.stopPropagation()
  const queue = (state.progress?.items || [])
    .filter((item) => item.type === "chore" && item.status === "queued")
    .map((item) => item.id.slice("chore:".length))
  const from = queue.indexOf(source)
  const to = queue.indexOf(target.dataset.choreSlug)
  if (from < 0 || to < 0) return
  queue.splice(from, 1)
  queue.splice(to, 0, source)
  try {
    const response = await fetch("/api/chores/reorder", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ queue_order: queue }),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || "Could not reorder queued chores")
    await refreshProgress()
  } catch (error) {
    el("progress-source-note").textContent = error.message
    el("progress-source-note").classList.add("warning")
    await refreshProgress()
  }
})

window.addEventListener("beforeunload", () => {
  resizeObserver.disconnect()
  closeSocket()
})
window.addEventListener("focus", () => {
  if (state.selectedPaneId && state.terminalReady) terminal.focus()
})

const managedWork = initManagedWorkCard({ fetchJson })
initObservabilityCard({ fetchJson })
initGridResize(dashboardGrid)
void refreshAgents()
void refreshWorkday()
void refreshProgress()
void refreshWatcherHealth()
void refreshUsagePills()
setInterval(() => void refreshWorkday(), 60_000)
setInterval(() => {
  void refreshAgents()
  void refreshProgress()
}, 30_000)
setInterval(() => void refreshWatcherHealth(), 15_000)
setInterval(() => void refreshUsagePills(), 60_000)
