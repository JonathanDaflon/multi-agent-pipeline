import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer as createHttpServer, request as httpRequest } from "node:http"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { connect as connectTcp } from "node:net"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

const ROOT = resolve(new URL("..", import.meta.url).pathname)
const SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url))

async function freePort() {
  const server = createHttpServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const port = server.address().port
  await new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()))
  return port
}

function request(port, { method, path, hostHeader, origin, body = "" }) {
  return new Promise((resolveRequest, reject) => {
    const request = httpRequest({
      hostname: "127.0.0.1",
      port,
      method,
      path,
      headers: {
        Host: hostHeader,
        ...(origin ? { Origin: origin } : {}),
        ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}),
      },
    }, (response) => {
      let responseBody = ""
      response.setEncoding("utf8")
      response.on("data", (chunk) => { responseBody += chunk })
      response.on("end", () => resolveRequest({ status: response.statusCode, body: responseBody }))
    })
    request.on("error", (error) => reject(new Error(`${method} ${path} failed: ${error.message}`)))
    request.end(body)
  })
}

async function websocketUpgrade(port, hostHeader, origin) {
  const socket = connectTcp(port, "127.0.0.1")
  let response = ""
  const result = new Promise((resolveResponse, reject) => {
    const timeout = setTimeout(() => {
      socket.destroy()
      reject(new Error("WebSocket connection did not close after a foreign Host header"))
    }, 5_000)
    const finish = () => {
      clearTimeout(timeout)
      resolveResponse(response)
    }
    socket.once("connect", () => socket.write([
      "GET /ws HTTP/1.1",
      `Host: ${hostHeader}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      "Sec-WebSocket-Version: 13",
      `Origin: ${origin}`,
      "",
      "",
    ].join("\r\n")))
    socket.on("data", (chunk) => { response += chunk.toString("utf8") })
    socket.once("close", finish)
    socket.once("error", (error) => {
      if (error.code === "ECONNRESET") finish()
      else reject(error)
    })
  })
  return result
}

test("server rejects foreign Host headers on GET, POST, and WebSocket upgrade", async () => {
  const home = await mkdtemp(join(tmpdir(), "qa-server-host-"))
  const apiPort = await freePort()
  let webPort = await freePort()
  while (webPort === apiPort) webPort = await freePort()
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: home,
      QA_DASHBOARD_API_PORT: String(apiPort),
      QA_DASHBOARD_WEB_PORT: String(webPort),
      QA_DASHBOARD_MASTER_PROFILE: "opencode",
      QA_DASHBOARD_STATE_DIR: join(home, "state"),
      QA_DASHBOARD_TEST_API_ONLY: "1",
      QA_DASHBOARD_DISABLE_WINDOW_MANAGER: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let output = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk) => { output += chunk })
  child.stderr.on("data", (chunk) => { output += chunk })

  try {
    await new Promise((resolveReady, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Server did not start: ${output}`)), 15_000)
      const checkReady = () => {
        if (output.includes(`qa-dashboard test API: http://127.0.0.1:${apiPort}`)) {
          clearTimeout(timeout)
          resolveReady()
        }
      }
      child.stdout.on("data", checkReady)
      child.once("error", (error) => {
        clearTimeout(timeout)
        reject(error)
      })
      child.once("exit", (code) => {
        clearTimeout(timeout)
        reject(new Error(`Server exited before listening (${code}): ${output}`))
      })
      checkReady()
    })

    const hostHeader = `evil.example:${apiPort}`
    const getResponse = await request(apiPort, {
      method: "GET", path: "/api/health", hostHeader,
    })
    assert.equal(getResponse.status, 403)
    assert.match(getResponse.body, /local host required/)

    const postResponse = await request(apiPort, {
      method: "POST",
      path: "/api/progress/ack",
      hostHeader,
      origin: `http://localhost:${webPort}`,
      body: "{}",
    })
    assert.equal(postResponse.status, 403)
    assert.match(postResponse.body, /local host required/)

    const upgradeResponse = await websocketUpgrade(apiPort, hostHeader, `http://localhost:${webPort}`)
    assert.doesNotMatch(upgradeResponse, /101 Switching Protocols/i)
  } finally {
    if (child.exitCode == null && child.signalCode == null) {
      child.kill("SIGTERM")
      await new Promise((resolveExit) => {
        const timeout = setTimeout(() => {
          child.kill("SIGKILL")
          resolveExit()
        }, 5_000)
        child.once("exit", () => {
          clearTimeout(timeout)
          resolveExit()
        })
      })
    }
    await rm(home, { recursive: true, force: true })
  }
})
