import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { getConfig } from "./core/config.mjs"

const execFileAsync = promisify(execFile)
const NOTIFIABLE_STATUSES = new Set(["review", "blocked"])
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function isDisabled(value) {
  return ["1", "true", "yes"].includes(String(value || "").toLowerCase())
}

async function sendMacOSNotification(slug, status) {
  if (process.platform !== "darwin") return
  if (!SLUG_PATTERN.test(slug) || !NOTIFIABLE_STATUSES.has(status)) return

  const script = `display notification "${status}" with title "${slug}"`
  await execFileAsync("osascript", ["-e", script], { encoding: "utf8", timeout: 5_000 })
}

export async function notifyChoreStatusChange({
  slug,
  fromStatus,
  status,
  notify = sendMacOSNotification,
  disabled = getConfig().environment.QA_DASHBOARD_DISABLE_NOTIFICATIONS,
}) {
  if (isDisabled(disabled) || fromStatus === status || !NOTIFIABLE_STATUSES.has(status)) return false
  if (typeof slug !== "string" || !SLUG_PATTERN.test(slug)) return false

  try {
    await notify(slug, status)
    return true
  } catch {
    // Notifications must not interrupt progress synchronization.
    return false
  }
}
