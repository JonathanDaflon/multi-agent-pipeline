export const AGENT_LIST_CACHE_MS = 5_000

export function createAgentListCache({ load, ttlMs = AGENT_LIST_CACHE_MS, now = Date.now } = {}) {
  if (typeof load !== "function") throw new Error("agent list loader is required")
  let value
  let cachedAt = -Infinity
  let loading

  async function get(force = false) {
    if (!force && value !== undefined && now() - cachedAt < ttlMs) return value
    if (loading) return loading
    loading = Promise.resolve().then(load).then((next) => {
      value = next
      cachedAt = now()
      return next
    }).finally(() => { loading = undefined })
    return loading
  }

  return {
    get,
    invalidate() {
      cachedAt = -Infinity
    },
  }
}
