import { WebSocket, WebSocketServer } from "ws"
import { localHostHeader } from "../local-host.mjs"

function localOrigin(request) {
  const origin = request.headers.origin
  return !origin || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
}

export function createTerminalProxy(services) {
  const { HOST, API_PORT, DASHBOARD_PORTS, getAgents, herdr } = services
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 * 1024 })

  function handleUpgrade(request, socket, head) {
    const url = new URL(request.url || "/", `http://${HOST}:${API_PORT}`)
    if (url.pathname !== "/ws" || !localOrigin(request)
      || !localHostHeader(request.headers.host, DASHBOARD_PORTS)) {
      socket.destroy()
      return
    }
    wss.handleUpgrade(request, socket, head, (websocket) => wss.emit("connection", websocket, request))
  }

  wss.on("connection", (websocket) => {
    let controller
    let frameBuffer = ""
    let attachGeneration = 0
    const send = (message) => {
      if (websocket.readyState === WebSocket.OPEN) websocket.send(JSON.stringify(message))
    }
    const release = (active = controller) => {
      if (!active || active.released) return
      active.released = true
      if (controller === active) controller = undefined
      try {
        active.child.stdin.write(`${JSON.stringify({ type: "terminal.release" })}\n`)
        active.child.stdin.end()
      } catch {}
      const killTimer = setTimeout(() => {
        if (active.child.exitCode == null) active.child.kill("SIGTERM")
      }, 1_500)
      killTimer.unref?.()
    }

    const attach = async (paneId, cols, rows) => {
      const generation = ++attachGeneration
      release()
      const agents = await getAgents(true)
      if (generation !== attachGeneration || websocket.readyState !== WebSocket.OPEN) return
      if (!agents.some((agent) => agent.pane_id === paneId)) {
        send({ type: "error", message: "That Herdr agent is no longer active." })
        return
      }
      const safeCols = Math.max(20, Math.min(240, Math.floor(Number(cols) || 100)))
      const safeRows = Math.max(8, Math.min(120, Math.floor(Number(rows) || 32)))
      const child = herdr.terminalControl(paneId, { cols: safeCols, rows: safeRows })
      const active = { child, paneId, released: false }
      controller = active
      frameBuffer = ""
      send({ type: "connecting", paneId })

      child.stdout.setEncoding("utf8")
      child.stdout.on("data", (chunk) => {
        frameBuffer += chunk
        let newline
        while ((newline = frameBuffer.indexOf("\n")) >= 0) {
          const line = frameBuffer.slice(0, newline)
          frameBuffer = frameBuffer.slice(newline + 1)
          if (!line.trim()) continue
          try {
            const frame = JSON.parse(line)
            if (frame.type === "terminal.frame") send({ type: "frame", frame })
            else if (frame.type === "terminal.closed") send({ type: "closed", reason: frame.reason })
          } catch {
            // Herdr terminal output is newline-delimited JSON.
          }
        }
      })
      let stderr = ""
      child.stderr.setEncoding("utf8")
      child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4_000) })
      child.on("error", (error) => send({ type: "error", message: error.message }))
      child.on("exit", (code) => {
        if (controller === active) controller = undefined
        if (code && stderr.trim()) send({ type: "error", message: stderr.trim().slice(-1_000) })
        if (websocket.readyState === WebSocket.OPEN) send({ type: "detached", paneId, code })
      })
    }

    websocket.on("message", (buffer) => {
      let message
      try { message = JSON.parse(buffer.toString("utf8")) } catch { return }
      if (message.type === "attach" && typeof message.paneId === "string") {
        void attach(message.paneId, message.cols, message.rows).catch((error) => send({ type: "error", message: error.message }))
        return
      }
      if (!controller || controller.released) return
      if (message.type === "input" && typeof message.text === "string") {
        controller.child.stdin.write(`${JSON.stringify({ type: "terminal.input", text: message.text })}\n`)
      } else if (message.type === "binary-input" && typeof message.bytes === "string") {
        controller.child.stdin.write(`${JSON.stringify({ type: "terminal.input", bytes: message.bytes })}\n`)
      } else if (message.type === "resize") {
        const cols = Math.max(20, Math.min(240, Math.floor(Number(message.cols) || 80)))
        const rows = Math.max(8, Math.min(120, Math.floor(Number(message.rows) || 24)))
        controller.child.stdin.write(`${JSON.stringify({ type: "terminal.resize", cols, rows })}\n`)
      } else if (message.type === "scroll") {
        const lines = Math.max(1, Math.min(100, Math.floor(Number(message.lines) || 1)))
        const direction = message.direction === "up" ? "up" : "down"
        const source = message.source === "page-key" ? "page_key" : "wheel"
        controller.child.stdin.write(`${JSON.stringify({ type: "terminal.scroll", direction, lines, source })}\n`)
      } else if (message.type === "release") release()
    })
    websocket.on("close", () => release())
    websocket.on("error", () => release())
  })

  return { wss, handleUpgrade, closeAll: () => { for (const client of wss.clients) client.close() } }
}
