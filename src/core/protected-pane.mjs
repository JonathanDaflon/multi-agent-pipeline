// The user's own interactive Herdr pane, if any. No wake, seat claim, stop or
// commit ever touches it. Set QA_DASHBOARD_PROTECTED_PANE_ID to a pane id such
// as "w1:p1"; when it is unset, no pane is protected.
export function protectedPaneId(env = process.env) {
  return String(env.QA_DASHBOARD_PROTECTED_PANE_ID || "").trim() || null
}

export const PROTECTED_PANE_ID = protectedPaneId()

export function isProtectedPane(paneId, protectedId = PROTECTED_PANE_ID) {
  return Boolean(protectedId) && paneId === protectedId
}
