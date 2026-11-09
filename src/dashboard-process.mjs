import { basename, resolve } from "node:path"

function normalizedPids(pids) {
  return new Set((pids || []).map((pid) => String(pid)).filter((pid) => /^\d+$/.test(pid)))
}

export function findDashboardPid({ apiPids, webPids, processes, root }) {
  const api = normalizedPids(apiPids)
  const web = normalizedPids(webPids)
  const rootPath = resolve(root)
  const serverPath = resolve(rootPath, "server.mjs")

  for (const pid of api) {
    if (!web.has(pid)) continue
    const info = processes instanceof Map ? processes.get(pid) : processes?.[pid]
    if (!info || resolve(info.cwd || "") !== rootPath) continue

    const args = String(info.command || "").trim().split(/\s+/)
    if (basename(args[0] || "") !== "node") continue
    const runsDashboardServer = args.slice(1).some((argument) =>
      !argument.startsWith("-") && resolve(info.cwd, argument) === serverPath
    )
    if (runsDashboardServer) return pid
  }
  return null
}

export function createDashboardController({
  root,
  apiPort,
  webPort,
  logPath,
  listPids,
  getProcessInfo,
  signalProcess,
  launchServer,
  sleep = (milliseconds) => new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds)),
  waitTimeoutMs = 10_000,
  pollIntervalMs = 100,
}) {
  async function snapshot() {
    const [apiPids, webPids] = await Promise.all([listPids(apiPort), listPids(webPort)])
    const api = normalizedPids(apiPids)
    const web = normalizedPids(webPids)
    const common = [...api].filter((pid) => web.has(pid))
    const processes = new Map(await Promise.all(common.map(async (pid) => [pid, await getProcessInfo(pid)])))
    return {
      apiPids: [...api],
      webPids: [...web],
      pid: findDashboardPid({ apiPids: [...api], webPids: [...web], processes, root }),
    }
  }

  function statusResult(pid) {
    return { pid: pid ? String(pid) : null, apiPort, webPort, logPath }
  }

  async function portsAreFree() {
    const [apiPids, webPids] = await Promise.all([listPids(apiPort), listPids(webPort)])
    return normalizedPids(apiPids).size === 0 && normalizedPids(webPids).size === 0
  }

  async function waitForPortsToClear() {
    const deadline = Date.now() + waitTimeoutMs
    while (Date.now() < deadline) {
      if (await portsAreFree()) return
      await sleep(pollIntervalMs)
    }
    if (await portsAreFree()) return
    throw new Error("Dashboard ports did not become free; refusing to start another server")
  }

  return {
    async status() {
      const current = await snapshot()
      return statusResult(current.pid)
    },

    async restart() {
      const current = await snapshot()
      const anyListeners = current.apiPids.length > 0 || current.webPids.length > 0
      if (!current.pid && anyListeners) {
        throw new Error("Dashboard ports are occupied by an unverified process; refusing to stop it")
      }

      if (current.pid) {
        const confirmation = await snapshot()
        if (confirmation.pid !== current.pid) {
          throw new Error("Dashboard process changed during restart; refusing to stop it")
        }
        await signalProcess(current.pid, "SIGTERM")
      }

      await waitForPortsToClear()
      const child = await launchServer({ root, logPath })
      if (!child?.pid) throw new Error("Dashboard server did not return a process id")
      return statusResult(child.pid)
    },
  }
}
