import { readFile, stat } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { getConfig } from "./core/config.mjs"

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

export async function readHelperWakeStatus({
  stateDir = getConfig().settings.stateDir,
  repoRoot = DEFAULT_REPO_ROOT,
  isAlive = processAlive,
} = {}) {
  const [pidContents, stateContents, codeStat] = await Promise.all([
    readFile(join(stateDir, "helper-wake.pid"), "utf8").catch((error) => {
      if (error.code === "ENOENT") return ""
      throw error
    }),
    readFile(join(stateDir, "helper-wake-state.json"), "utf8").catch((error) => {
      if (error.code === "ENOENT") return "{}"
      throw error
    }),
    stat(join(repoRoot, "src", "helper-wake.mjs")).catch(() => null),
  ])
  let state = {}
  try { state = JSON.parse(stateContents) }
  catch { state = {} }
  const [rawPid, rawCodeMtime, rawStartedAt] = pidContents.split(/\r?\n/)
  const parsedPid = Number.parseInt(rawPid, 10)
  const pid = Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : null
  const codeMtimeMs = Number(rawCodeMtime)
  const recordedCodeMtime = Number.isFinite(codeMtimeMs) && codeMtimeMs > 0 ? codeMtimeMs : null
  const currentCodeMtime = codeStat ? Math.floor(codeStat.mtimeMs) : null
  const alive = Boolean(pid && isAlive(pid))
  return {
    pid,
    alive,
    lastCycleAt: typeof state.last_cycle_at === "string" ? state.last_cycle_at : null,
    lastError: typeof state.last_error === "string" ? state.last_error : null,
    startedAt: rawStartedAt || null,
    codeMtimeMs: recordedCodeMtime,
    currentCodeMtimeMs: currentCodeMtime,
    staleCode: Boolean(alive && recordedCodeMtime && currentCodeMtime && currentCodeMtime > recordedCodeMtime),
  }
}
