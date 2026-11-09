import { execFile, spawn as defaultSpawn } from "node:child_process"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

// One terminal window per purpose. The app records the window's pid and title, so a later launch
// can reuse the window or close it. A recorded pid is signalled only while `ps` still shows the
// same title, so a pid the OS has reused is never touched.

export function windowRecordPath(stateDir, key) {
  return join(stateDir, "terminal-windows", `${String(key).replace(/[^a-zA-Z0-9_-]/g, "_")}.json`)
}

async function readRecord(path) {
  try { return JSON.parse(await readFile(path, "utf8")) }
  catch { return null }
}

async function writeRecord(path, record) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 })
  await rename(temporary, path)
}

export async function commandOf(pid, run = execFileAsync) {
  try { return (await run("ps", ["-o", "command=", "-p", String(pid)])).stdout.trim() }
  catch { return "" }
}

// Every live process as { pid, ppid }, from one ps call.
export async function processTable(run = execFileAsync) {
  const { stdout } = await run("ps", ["-A", "-o", "pid=,ppid="])
  return stdout.split("\n").map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, ppid]) => Number.isInteger(pid) && Number.isInteger(ppid))
    .map(([pid, ppid]) => ({ pid, ppid }))
}

// The window pid and everything under it: the shell, server and tee that a window's command runs.
export function treeOf(rootPid, table) {
  const pids = [rootPid]
  for (let index = 0; index < pids.length; index += 1) {
    for (const entry of table) if (entry.ppid === pids[index] && !pids.includes(entry.pid)) pids.push(entry.pid)
  }
  return pids
}

// Close the window the record names, and every process under it. Killing only the server leaves the
// shell and tee behind, which is how an old window outlived its restart.
export async function closeRecordedWindow(record, {
  command = (pid) => commandOf(pid),
  table = processTable,
  signal = (pid, name) => process.kill(pid, name),
} = {}) {
  if (!record?.pid || !record.title) return false
  if (!(await command(record.pid)).includes(`--title ${record.title}`)) return false
  for (const pid of treeOf(record.pid, await table()).reverse()) {
    try { signal(pid, "SIGTERM") }
    catch {}
  }
  return true
}

// Open a window for `key`. With `replace`, the previous window for that key is closed first. Without
// it, a window that is still open is reused and nothing is spawned.
export async function openTerminalWindow({
  key,
  title,
  terminal,
  args,
  cwd,
  env,
  stateDir,
  replace = false,
  spawner = defaultSpawn,
  command = (pid) => commandOf(pid),
  table = processTable,
  signal,
}) {
  const path = windowRecordPath(stateDir, key)
  const previous = await readRecord(path)
  const open = previous?.pid && (await command(previous.pid)).includes(`--title ${title}`)
  if (open && !replace) return { pid: previous.pid, reused: true, child: null }
  if (open) await closeRecordedWindow(previous, { command, table, signal })
  const child = spawner(terminal, args, { cwd, env, detached: true, stdio: "ignore" })
  if (child.pid) await writeRecord(path, { key, pid: child.pid, title, startedAt: new Date().toISOString() })
  child.unref()
  return { pid: child.pid, reused: false, child }
}
