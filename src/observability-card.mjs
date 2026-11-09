// Observability card: data-source freshness, layer health, router and PR links.
// All text is set with textContent.

const POLL_MS = 30_000

export function ageText(seconds) {
  if (seconds == null) return "never"
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  return `${Math.floor(seconds / 3600)}h`
}

export function stateClass(state) {
  return { ok: "ok", stale: "warn", error: "critical", attention: "warn", nodata: "muted" }[state] || "muted"
}

export function sourceRow(source) {
  const detail = source.state === "error" ? source.error || "error"
    : source.counts ? Object.entries(source.counts).map(([k, v]) => `${k} ${v}`).join(" · ")
      : ""
  return { label: source.name, state: source.state, age: ageText(source.age_seconds), detail }
}

export function layerRow(name, layer) {
  if (!layer) return { label: name, state: "nodata", detail: "unavailable" }
  const stalled = layer.stalled?.count ? ` · ${layer.stalled.count} stalled` : ""
  return { label: name, state: layer.status || "nodata", detail: `${layer.next_action || ""}${stalled}` }
}

export function prLinkRows(links = []) {
  return links.map((link) => ({
    label: link.task_id,
    state: link.mismatch ? "warn" : link.prs.length ? "ok" : "nodata",
    detail: `${link.status}${link.suggested && link.suggested !== link.status ? ` → ${link.suggested}` : ""} · ${link.prs.map((pr) => `#${pr.number} ${pr.state}`).join(", ") || "no PR"}`,
  }))
}

function row(parent, { label, state, age, detail }) {
  const item = document.createElement("div")
  item.className = `observability-row ${stateClass(state)}`
  const dot = document.createElement("span")
  dot.className = "observability-dot"
  const name = document.createElement("span")
  name.className = "observability-label"
  name.textContent = label
  const text = document.createElement("span")
  text.className = "observability-detail"
  text.textContent = detail || ""
  text.title = detail || ""
  item.append(dot, name, text)
  if (age) {
    const when = document.createElement("span")
    when.className = "observability-age"
    when.textContent = age
    item.append(when)
  }
  parent.append(item)
}

function section(parent, title) {
  const heading = document.createElement("div")
  heading.className = "observability-section"
  heading.textContent = title
  parent.append(heading)
}

export function initObservabilityCard({ fetchJson }) {
  const list = document.getElementById("observability-list")
  const count = document.getElementById("observability-count")
  const note = document.getElementById("observability-note")
  if (!list) return { refresh: async () => {} }

  function render(data) {
    list.replaceChildren()
    section(list, "Sources")
    for (const source of data.sources || []) row(list, sourceRow(source))
    section(list, "Layers")
    row(list, layerRow("work", data.work))
    row(list, layerRow("task", data.task))
    section(list, "Router")
    const router = data.router || {}
    row(list, {
      label: "wake",
      state: data.watcher?.alive ? (router.failures_last_hour ? "warn" : "ok") : "error",
      detail: `${router.deliveries_last_hour ?? 0} deliveries/h · ${router.failures_last_hour ?? 0} failed · pending ${data.watcher?.pending ?? 0}`,
      age: ageText(data.watcher?.last_cycle_age_seconds),
    })
    section(list, "PRs and tasks")
    const links = prLinkRows(data.pr_links || [])
    if (!links.length) row(list, { label: "none", state: "nodata", detail: "no task folders" })
    for (const link of links) row(list, link)
    const problems = (data.sources || []).filter((s) => s.state !== "ok").length
      + (data.pr_links || []).filter((l) => l.mismatch).length
      + (data.work?.status === "attention" ? 1 : 0) + (data.task?.status === "attention" ? 1 : 0)
    count.textContent = problems ? `${problems} to check` : "all good"
    count.className = `count-badge ${problems ? "warn" : "ok"}`
    note.textContent = `Updated ${new Date(data.generated_at || Date.now()).toLocaleTimeString()}`
  }

  async function refresh() {
    try { render(await fetchJson("/api/layers")) }
    catch { note.textContent = "Observability unavailable" }
  }
  void refresh()
  setInterval(() => void refresh(), POLL_MS)
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void refresh() })
  return { refresh }
}
