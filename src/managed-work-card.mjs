const STATUSES = ["approved", "changes_requested", "rejected", "deferred"]
const POLL_MS = 30_000

export function formatAge(createdAt, now = Date.now()) {
  const time = Date.parse(createdAt)
  if (!Number.isFinite(time)) return ""
  const seconds = Math.max(0, Math.floor((now - time) / 1000))
  if (seconds < 60) return "now"
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

export function shortSummary(text, max = 80) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim()
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

export function kindLabel(kind) {
  return String(kind || "item").replace(/[_-]+/g, " ")
}

export function proposedAnswer(item) {
  const value = item?.proposed_answer ?? item?.proposal
  return typeof value === "string" && value.trim() ? value : ""
}

// Returns an error message, or "" when the decision can be sent.
export function validateDecision(status, note) {
  if (!STATUSES.includes(status)) return "Unknown decision."
  if (status === "changes_requested" && !String(note ?? "").trim()) return "Add a note to request changes."
  return ""
}

export function buildDecisionPayload(item, status, note, decisionId) {
  const body = String(note ?? "").trim()
  return {
    decision_id: decisionId,
    work_id: item.id,
    status,
    body: body || null,
    version: item.version,
  }
}

export function itemSignature(items, now = Date.now()) {
  return items.map((item) => `${item.id}|${item.version}|${item.kind}|${shortSummary(item.summary)}|${formatAge(item.created_at, now)}`).join("\n")
}

const CONFLICT_MESSAGES = {
  already_decided: "This was already decided.",
  not_open: "This item is no longer open.",
  decision_id_conflict: "Decision id conflict. Try again.",
  unknown_item: "This item no longer exists.",
}

// Plain-text reason for a refused decision. Never returns raw JSON.
export function decisionErrorMessage(status, result) {
  const body = result && typeof result === "object" ? result : {}
  if (status === 400) {
    const first = Array.isArray(body.errors) ? body.errors.find((entry) => typeof entry === "string" && entry.trim()) : ""
    return first || (typeof body.reason === "string" && body.reason) || "The decision was not valid."
  }
  if (status === 409) return CONFLICT_MESSAGES[body.reason] || "This item changed. Refresh and try again."
  if (status === 403) return "The server refused the request."
  return "Could not send the decision."
}

export function deferredRow(entry, now = Date.now()) {
  return {
    id: entry.id,
    kind: kindLabel(entry.kind),
    summary: shortSummary(entry.summary),
    age: formatAge(entry.decided_at, now),
  }
}

export function deferredSignature(entries, now = Date.now()) {
  return entries.map((entry) => {
    const row = deferredRow(entry, now)
    return `${row.id}|${entry.version}|${row.kind}|${row.summary}|${row.age}`
  }).join("\n")
}

export function badgeTitle(counts, itemCount) {
  const pending = counts?.pending ?? itemCount
  return `${pending} pending, ${counts?.deferred ?? 0} deferred`
}

const FOCUSABLE = "button:not([disabled]), textarea:not([disabled]), [href], input:not([disabled])"

function make(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

export function initManagedWorkCard({ fetchJson }) {
  const list = document.getElementById("managed-work-list")
  const count = document.getElementById("managed-work-count")
  const note = document.getElementById("managed-work-source-note")
  const deferredToggle = document.getElementById("managed-work-deferred-toggle")
  const deferredList = document.getElementById("managed-work-deferred")
  const deferredCount = document.getElementById("managed-work-deferred-count")
  const proposalsToggle = document.getElementById("managed-work-proposals-toggle")
  const proposalsList = document.getElementById("managed-work-proposals")
  const proposalsCount = document.getElementById("managed-work-proposals-count")
  let data = { items: [], deferred: [], proposals: [], counts: { pending: 0, proposals: 0 } }
  let deferredKey = ""
  let listKey = ""
  let proposalsKey = ""
  let current = null // { item, opener }
  let busy = false
  let modal = null

  function renderItems() {
    const key = itemSignature(data.items)
    if (key === listKey) return
    listKey = key
    const focusedId = list.contains(document.activeElement) ? document.activeElement.dataset.itemId : null
    list.replaceChildren()
    if (!data.items.length) {
      list.append(make("div", "empty-row", "Nothing needs you"))
      return
    }
    for (const item of data.items) {
      const button = make("button", "managed-work-item")
      button.type = "button"
      button.dataset.itemId = item.id
      button.append(
        make("span", "managed-work-kind", kindLabel(item.kind)),
        make("span", "managed-work-summary", shortSummary(item.summary)),
        make("span", "managed-work-age", formatAge(item.created_at)),
      )
      button.addEventListener("click", () => openModal(item, button))
      list.append(button)
    }
    if (focusedId) itemButton(focusedId)?.focus()
  }

  function itemButton(id) {
    return [...list.querySelectorAll(".managed-work-item"), ...deferredList.querySelectorAll(".managed-work-item")].find((button) => button.dataset.itemId === id)
  }

  function renderDeferred() {
    const entries = data.deferred || []
    deferredCount.textContent = String(data.counts?.deferred ?? entries.length)
    const key = deferredSignature(entries)
    if (key === deferredKey) return
    deferredKey = key
    const focusedId = deferredList.contains(document.activeElement) ? document.activeElement.dataset.itemId : null
    deferredList.replaceChildren()
    if (!entries.length) {
      deferredList.append(make("div", "empty-row", "Nothing deferred"))
      return
    }
    for (const entry of entries) {
      const row = deferredRow(entry)
      const button = make("button", "managed-work-item")
      button.type = "button"
      button.dataset.itemId = entry.id
      button.append(
        make("span", "managed-work-kind", row.kind),
        make("span", "managed-work-summary", row.summary),
        make("span", "managed-work-age", row.age),
      )
      button.addEventListener("click", () => openModal(entry, button))
      deferredList.append(button)
    }
    if (focusedId) itemButton(focusedId)?.focus()
  }

  function renderProposals() {
    const proposals = data.proposals || []
    proposalsCount.textContent = String(data.counts?.proposals ?? proposals.length)
    const key = JSON.stringify(proposals)
    if (key === proposalsKey) return
    proposalsKey = key
    proposalsList.replaceChildren()
    if (!proposals.length) {
      proposalsList.append(make("div", "empty-row", "No proposals"))
      return
    }
    for (const proposal of proposals) {
      const row = make("div", "managed-work-proposal")
      const head = make("div", "managed-work-proposal-head")
      head.append(make("span", "managed-work-kind", proposal.layer || "layer"), make("span", "managed-work-proposal-state", proposal.state || ""))
      if (proposal.auto_high) head.append(make("span", "managed-work-pill", "auto-high"))
      row.append(head)
      if (proposal.cheapest_alternative) row.append(make("div", "data-meta", `Cheapest alternative: ${proposal.cheapest_alternative}`))
      if (proposal.expected_effect) row.append(make("div", "data-meta", `Expected effect: ${proposal.expected_effect}`))
      proposalsList.append(row)
    }
  }

  function render() {
    count.textContent = String(data.counts?.pending ?? data.items.length)
    count.title = badgeTitle(data.counts, data.items.length)
    note.textContent = data.generated_at ? `Updated ${formatAge(data.generated_at)}`.replace("Updated now", "Updated just now") : ""
    note.classList.remove("warning")
    renderItems()
    renderDeferred()
    renderProposals()
  }

  // The shared fetchJson cannot send headers, so the card calls fetch directly with the same error handling.
  async function fetchManagedWork() {
    const response = await fetch("/api/managed-work", { cache: "no-store", headers: { "x-managed-work": "card" } })
    const body = await response.json()
    if (!response.ok) throw new Error(body.error || `${response.status} ${response.statusText}`)
    return body
  }

  async function refresh() {
    try {
      const next = await fetchManagedWork()
      data = { items: [], deferred: [], proposals: [], counts: {}, ...next }
      render()
    } catch (error) {
      note.textContent = "Managed work unavailable"
      note.classList.add("warning")
    }
  }

  function buildModal() {
    const backdrop = make("div", "managed-work-backdrop")
    backdrop.hidden = true
    const dialog = make("div", "managed-work-modal")
    dialog.setAttribute("role", "dialog")
    dialog.setAttribute("aria-modal", "true")
    dialog.setAttribute("aria-labelledby", "managed-work-modal-title")
    dialog.tabIndex = -1
    const kind = make("div", "managed-work-kind")
    kind.id = "managed-work-modal-title"
    const message = make("div", "managed-work-message")
    message.setAttribute("role", "status")
    const summary = make("p", "managed-work-modal-summary")
    const answerLabel = make("div", "managed-work-label", "Proposed answer")
    const answer = make("p", "managed-work-modal-answer")
    const noteLabel = make("label", "managed-work-label", "Note (optional)")
    noteLabel.htmlFor = "managed-work-note"
    const textarea = make("textarea", "managed-work-note")
    textarea.id = "managed-work-note"
    textarea.rows = 3
    const actions = make("div", "managed-work-actions")
    const buttons = {}
    for (const [status, label] of [["approved", "Approve"], ["changes_requested", "Request changes"], ["rejected", "Reject"], ["deferred", "Defer"]]) {
      const button = make("button", `managed-work-action ${status}`, label)
      button.type = "button"
      button.addEventListener("click", () => void decide(status))
      buttons[status] = button
      actions.append(button)
    }
    dialog.append(kind, message, summary, answerLabel, answer, noteLabel, textarea, actions)
    backdrop.append(dialog)
    backdrop.addEventListener("mousedown", (event) => { if (event.target === backdrop) closeModal() })
    backdrop.addEventListener("keydown", onModalKeydown)
    document.body.append(backdrop)
    return { backdrop, dialog, kind, message, summary, answerLabel, answer, textarea, buttons }
  }

  function fillModal() {
    const item = current.item
    modal.kind.textContent = kindLabel(item.kind)
    modal.summary.textContent = item.summary || ""
    const text = proposedAnswer(item)
    modal.answerLabel.hidden = !text
    modal.answer.hidden = !text
    modal.answer.textContent = text
  }

  function setBusy(value) {
    busy = value
    for (const button of Object.values(modal.buttons)) button.disabled = value
    modal.dialog.setAttribute("aria-busy", String(value))
  }

  function openModal(item, opener) {
    if (!modal) modal = buildModal()
    current = { item, opener }
    modal.textarea.value = ""
    modal.message.textContent = ""
    modal.message.classList.remove("error")
    setBusy(false)
    fillModal()
    modal.backdrop.hidden = false
    modal.dialog.focus()
  }

  function closeModal() {
    if (!current) return
    const { item, opener } = current
    current = null
    modal.backdrop.hidden = true
    // The list can be rebuilt while the modal is open, so look the item up again.
    const target = itemButton(item.id) || (opener?.isConnected ? opener : null) || list.querySelector(".managed-work-item")
    target?.focus()
  }

  function onModalKeydown(event) {
    if (event.key === "Escape") {
      event.preventDefault()
      closeModal()
      return
    }
    if (event.key !== "Tab") return
    const focusable = [...modal.dialog.querySelectorAll(FOCUSABLE)]
    if (!focusable.length) {
      event.preventDefault()
      modal.dialog.focus()
      return
    }
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (event.shiftKey && (document.activeElement === first || document.activeElement === modal.dialog)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  function showMessage(text, isError = true) {
    modal.message.textContent = text
    modal.message.classList.toggle("error", isError)
  }

  async function decide(status) {
    if (busy || !current) return
    const problem = validateDecision(status, modal.textarea.value)
    if (problem) {
      showMessage(problem)
      modal.textarea.focus()
      return
    }
    const item = current.item
    setBusy(true)
    showMessage("")
    let closeAfter = false
    try {
      const response = await fetch("/api/managed-work/decision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildDecisionPayload(item, status, modal.textarea.value, crypto.randomUUID())),
      })
      const result = await response.json().catch(() => ({}))
      if (response.ok && result.ok) {
        closeAfter = true
      } else if (response.status === 409 && result.reason === "stale") {
        await refresh()
        const fresh = data.items.find((entry) => entry.id === item.id) || (data.deferred || []).find((entry) => entry.id === item.id)
        if (fresh && current) {
          current.item = fresh
          fillModal()
          showMessage("This changed, here is the new summary")
        } else {
          closeAfter = true
        }
      } else if (response.status === 409) {
        showMessage(decisionErrorMessage(409, result))
        closeAfter = true
      } else {
        showMessage(decisionErrorMessage(response.status, result))
      }
    } catch {
      showMessage("Could not send the decision.")
    }
    if (current) setBusy(false)
    if (closeAfter) {
      closeModal()
      await refresh()
    }
  }

  deferredToggle.addEventListener("click", () => {
    const open = deferredToggle.getAttribute("aria-expanded") !== "true"
    deferredToggle.setAttribute("aria-expanded", String(open))
    deferredList.hidden = !open
  })

  proposalsToggle.addEventListener("click", () => {
    const open = proposalsToggle.getAttribute("aria-expanded") !== "true"
    proposalsToggle.setAttribute("aria-expanded", String(open))
    proposalsList.hidden = !open
  })

  // A small listener socket on /ws. Terminal frames also use /ws, so ignore anything that is not {type:"changed"}.
  function listen() {
    const protocol = location.protocol === "https:" ? "wss:" : "ws:"
    let socket
    try { socket = new WebSocket(`${protocol}//${location.host}/ws`) } catch { return }
    socket.addEventListener("message", (event) => {
      let message
      try { message = JSON.parse(event.data) } catch { return }
      if (message?.type === "changed") void refresh()
    })
    socket.addEventListener("close", () => setTimeout(listen, 5_000))
  }

  void refresh()
  listen()
  setInterval(() => void refresh(), POLL_MS)
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void refresh() })
  return { refresh }
}
