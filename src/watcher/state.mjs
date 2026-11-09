import { randomUUID } from "node:crypto"
import { appendFile, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { getConfig } from "../core/config.mjs"

export function statePaths(stateDir) {
  return {
    directory: stateDir,
    pid: join(stateDir, "helper-wake.pid"),
    state: join(stateDir, "helper-wake-state.json"),
    log: join(stateDir, "helper-wake.log"),
  }
}

export function stateDirectory() {
  return getConfig().settings.stateDir
}

export async function logWake(logPath, entry) {
  await appendFile(logPath, `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`, {
    encoding: "utf8",
    mode: 0o600,
  })
}

export async function readState(path) {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"))
    return {
      prompts: parsed.prompts && typeof parsed.prompts === "object" ? parsed.prompts : {},
      actions: parsed.actions && typeof parsed.actions === "object" ? parsed.actions : {},
      notifications: parsed.notifications && typeof parsed.notifications === "object" ? parsed.notifications : {},
      last_cycle_at: typeof parsed.last_cycle_at === "string" ? parsed.last_cycle_at : null,
      last_error: typeof parsed.last_error === "string" ? parsed.last_error : null,
      last_error_at: typeof parsed.last_error_at === "string" ? parsed.last_error_at : null,
    }
  } catch (error) {
    if (error.code !== "ENOENT") return { prompts: {}, actions: {}, notifications: {}, last_cycle_at: null, last_error: null }
    return { prompts: {}, actions: {}, notifications: {}, last_cycle_at: null, last_error: null }
  }
}

export async function readMasterState(path) {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"))
    return {
      masterQueue: parsed.masterQueue && typeof parsed.masterQueue === "object" ? parsed.masterQueue : {},
      masterPrompted: parsed.masterPrompted && typeof parsed.masterPrompted === "object" ? parsed.masterPrompted : {},
      masterSeenEventIds: parsed.masterSeenEventIds && typeof parsed.masterSeenEventIds === "object"
        ? parsed.masterSeenEventIds : null,
      lastMasterPingAt: Number.isFinite(Number(parsed.lastMasterPingAt)) ? Number(parsed.lastMasterPingAt) : null,
      lastDesktopNotificationAt: Number.isFinite(Number(parsed.lastDesktopNotificationAt))
        ? Number(parsed.lastDesktopNotificationAt) : null,
      masterLastPromptByWork: parsed.masterLastPromptByWork && typeof parsed.masterLastPromptByWork === "object"
        ? parsed.masterLastPromptByWork : {},
    }
  } catch {
    return {
      masterQueue: {}, masterPrompted: {}, masterSeenEventIds: null,
      lastMasterPingAt: null, lastDesktopNotificationAt: null, masterLastPromptByWork: {},
    }
  }
}

export async function writeState(path, state) {
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, path)
}
