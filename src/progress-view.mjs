export const FINISHED_STATUSES = new Set(["done", "complete", "completed", "closed", "cancelled", "canceled", "mergeready", "merged", "published"])
// The review group: submitted, sent back for rework, or approved and waiting for merge.
export const REVIEW_GROUP = new Set(["needsreview", "changesrequested", "reviewed", "folderreview", "cichecks", "coderabbit", "humanreview"])
const PROGRESS_GROUP = new Set(["inprogress", "working", "approved", "propen"])
const TYPE_ORDER = ["task", "ask", "chore"]
const STATES = ["review", "changes_requested", "in_progress", "blocked", "open", "queued"]

function choreState(item, choreStates) {
  if (item.type !== "chore") return null
  const status = String(item.status || "")
  const group = choreStates?.groups?.[status]
  if (!group) return null
  return {
    status,
    group,
    color: choreStates.colors?.[status] || null,
    label: choreStates.labels?.[status] || String(status).replace(/_/g, " "),
  }
}

// Chore labels come from the progress API; other sources keep their plain labels.
export function statusLabel(status, choreStates, type = "task") {
  if (type === "chore" && choreStates?.labels?.[status]) return choreStates.labels[status]
  return String(status || "unknown").replace(/_/g, " ")
}

export function progressItemPresentation(item = {}, choreStates) {
  const status = String(item.status || "").toLowerCase().replace(/[^a-z]/g, "")
  const chore = choreState(item, choreStates)
  const dismissOnClick = chore
    ? chore.group === "final"
    : Boolean(item.requires_ack) || FINISHED_STATUSES.has(status)
  const statusAccent = chore ? "chore"
    : dismissOnClick ? "done"
      : status === "changesrequested" ? "changes-requested"
        : REVIEW_GROUP.has(status) ? "review"
          : status === "blocked" ? "blocked"
            : status === "queued" ? "queued"
              : PROGRESS_GROUP.has(status) ? "progress"
                : ["open", "todo", "assigned", "unknown"].includes(status) ? "open" : ""
  return {
    dismissOnClick,
    showChoreActions: item.type === "chore" && status === "inprogress",
    statusAccent,
    reviewGroup: chore?.group === "review" || REVIEW_GROUP.has(status),
    color: chore?.color || null,
  }
}

export function progressState(item = {}, choreStates) {
  const status = String(item.status || "").toLowerCase().replace(/[^a-z]/g, "")
  const chore = choreState(item, choreStates)
  if (chore?.group === "final") return "done"
  if (chore?.group === "review") return status === "changesrequested" ? "changes_requested" : "review"
  if (chore?.group === "active") {
    if (status === "blocked") return "blocked"
    if (status === "queued") return "queued"
    if (status === "inprogress") return "in_progress"
    return "open"
  }
  const presentation = progressItemPresentation(item, choreStates)
  if (presentation.dismissOnClick) return "done"
  if (status === "changesrequested") return "changes_requested"
  if (presentation.reviewGroup) return "review"
  if (status === "blocked") return "blocked"
  if (status === "queued") return "queued"
  if (presentation.statusAccent === "progress") return "in_progress"
  return "open"
}

export function progressCounts(items = [], choreStates) {
  const counts = Object.fromEntries(TYPE_ORDER.map((type) => [type, {
    total: 0, in_review: 0, review: 0, changes_requested: 0, in_progress: 0, blocked: 0, open: 0, queued: 0,
  }]))
  for (const item of items) {
    const type = item.type
    if (!Object.hasOwn(counts, type)) continue
    const state = progressState(item, choreStates)
    if (state === "done") continue
    counts[type].total += 1
    if (state === "review" || state === "changes_requested") counts[type].in_review += 1
    counts[type][state] += 1
  }
  return counts
}

// Pill tone per state. Colors come from the shared --state-* variables in style.css.
const STATE_TONES = {
  review: "review",
  changes_requested: "changes-requested",
  in_progress: "progress",
  blocked: "blocked",
  open: "open",
  queued: "queued",
  done: "done",
}

export function progressTone(item = {}, choreStates) {
  return STATE_TONES[progressState(item, choreStates)]
}

export function progressColor(item = {}, choreStates) {
  const chore = choreState(item, choreStates)
  if (chore?.color) return chore.color
  const tone = STATE_TONES[progressState(item, choreStates)]
  return choreStates?.tone_colors?.[tone] || null
}

export function progressCountsMarkup(counts, choreStates) {
  const labels = { task: "Tasks", ask: "Asks", chore: "Chores" }
  return TYPE_ORDER.map((type) => {
    const count = counts[type]
    const tone = count.in_review ? "review" : count.in_progress ? "progress" : "queued"
    const color = choreStates?.tone_colors?.[tone]
    const style = color ? ` style="--pill-tone:${color}"` : ""
    const review = count.in_review ? ` · ${count.in_review} in review` : ""
    const accessibleStates = [
      ...(count.in_review ? [`${count.in_review} in review${count.changes_requested ? `, including ${count.changes_requested} changes requested` : ""}`] : []),
      ...["in_progress", "blocked", "open", "queued"]
        .filter((key) => count[key] > 0)
        .map((key) => `${count[key]} ${{ in_progress: "in progress", blocked: "blocked", open: "open", queued: "queued" }[key]}`),
    ]
    const accessible = accessibleStates.join("; ") || "none open"
    return `<span class="progress-type-pill state-pill tone-${tone}"${style} role="group" aria-label="${labels[type]}: ${count.total}; ${accessible}" title="${labels[type]}: ${accessible}"><span class="progress-type-label">${labels[type]}</span><strong>${count.total}</strong>${review}</span>`
  }).join("")
}

export function sortProgressItems(items = [], choreStates) {
  const rank = { done: 0, review: 1, changes_requested: 1, blocked: 2, in_progress: 2, open: 3, queued: 3 }
  return items.map((item, index) => ({ item, index, state: progressState(item, choreStates) }))
    .sort((left, right) => rank[left.state] - rank[right.state]
      || Number(Boolean(right.item.priority_override)) - Number(Boolean(left.item.priority_override))
      || left.index - right.index)
    .map(({ item }) => item)
}

export function progressMetaMarkup(item = {}, escapeHtml = String) {
  const fields = [
    item.owner ? `Owner: ${escapeHtml(item.owner)}` : "",
    item.agent
      ? `<button class="progress-agent-link" type="button" data-progress-agent="${escapeHtml(item.agent)}" aria-label="Select agent ${escapeHtml(item.agent)}">Agent: ${escapeHtml(item.agent)}</button>`
      : "",
  ].filter(Boolean)
  return fields.join(" · ") || "No owner or agent"
}
