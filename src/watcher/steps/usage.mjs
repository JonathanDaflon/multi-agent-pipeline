import { cpus, loadavg } from "node:os"
import { HELPER_WAKE_CPU_THRESHOLD } from "../constants.mjs"

export function cpuLoadRatio(loadAverage = loadavg(), cpuCount = cpus().length) {
  const firstMinuteLoad = Number(Array.isArray(loadAverage) ? loadAverage[0] : loadAverage)
  const cores = Number(cpuCount)
  if (!Number.isFinite(firstMinuteLoad) || !Number.isFinite(cores) || cores < 1) return Infinity
  return firstMinuteLoad / cores
}

// The machine-load guard for one cycle. Pure: it returns the decision and the log entry.
// `bypass` is set by tests (QA_DASHBOARD_WAKE_CPU_GUARD=off) so a loaded machine cannot skip them.
export function cpuGuard({ load, cores, bypass = false, threshold = HELPER_WAKE_CPU_THRESHOLD }) {
  const loadRatio = cpuLoadRatio(load, cores)
  const skip = loadRatio > threshold && !bypass
  return {
    skip,
    loadRatio,
    logEntry: {
      event: "cpu_guard_skip",
      load_1m: Number(Array.isArray(load) ? load[0] : load),
      cpu_count: Number(cores),
      load_ratio: Number.isFinite(loadRatio) ? Number(loadRatio.toFixed(3)) : null,
    },
  }
}
