// Pure helpers for the sidebar's seat sections. The sidebar shows seats, not
// processes: every seat row exists, even when it is empty or its pane is gone.

export const SEAT_SECTIONS = Object.freeze([
  { role: "work-manager", label: "WORK MANAGER" },
  { role: "task-master", label: "TASK MASTER" },
  { role: "chore", label: "CHORE" },
  { role: "ask", label: "ASK" },
  { role: "task", label: "TASK" },
  { role: "arch-reviewer", label: "ARCH REVIEWER" },
])

// Working is blue, idle is grey, blocked is red; anything else is neutral and
// explained by the tooltip.
const STATE_DOTS = Object.freeze({
  active: { dot: "blue", tooltip: "working" },
  idle: { dot: "grey", tooltip: "idle" },
  blocked: { dot: "red", tooltip: "blocked" },
})

export function seatRow(entry) {
  const base = { seat: entry.seat, role: entry.role, label: entry.seat }
  if (!entry.occupant) {
    return { ...base, status: "empty", occupied: false, dot: "hollow", text: "empty", tooltip: `${entry.seat} is empty` }
  }
  if (!entry.alive) {
    return { ...base, status: "gone", occupied: false, dot: "red", text: "gone", tooltip: `${entry.seat}: pane is gone; vacate the seat` }
  }
  const stateName = entry.state === "waiting-for-you" ? "blocked" : entry.state
  const state = STATE_DOTS[stateName] || {
    dot: "neutral",
    tooltip: !stateName || stateName === "unknown" ? "starting or unknown" : stateName,
  }
  const occupantName = entry.occupant.agent_name
  return {
    ...base,
    status: "occupied",
    occupied: true,
    paneId: entry.occupant.pane_id || null,
    // The occupant's name shows only when it differs from the seat id.
    displayName: occupantName && occupantName !== entry.seat ? occupantName : null,
    profile: entry.occupant.profile || null,
    model: entry.occupant.model || null,
    dot: state.dot,
    tooltip: state.tooltip,
    text: null,
  }
}

// One section per role in SEAT_SECTIONS order, with its seat rows and counts.
export function seatSections(roster = []) {
  return SEAT_SECTIONS.map((section) => {
    const rows = roster.filter((entry) => entry.role === section.role).map(seatRow)
    const occupied = rows.filter((row) => row.occupied).length
    return { ...section, rows, occupied, total: rows.length, count: `${occupied}/${rows.length}` }
  })
}
