import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { cp, lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises"
import { dirname, relative, resolve, sep, join } from "node:path"
import { getConfig } from "./core/config.mjs"

const execFileAsync = promisify(execFile)
const MAX_SNAPSHOTS = 10

async function git(repoRoot, args) {
  try {
    return await execFileAsync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    })
  } catch (error) {
    throw new Error(error.stderr?.trim() || error.message || `git ${args[0]} failed`)
  }
}

function inside(parent, path) {
  const child = relative(parent, path)
  return child === "" || (!child.startsWith(`..${sep}`) && child !== ".." && !child.startsWith(sep))
}

function snapshotTimestamp(now) {
  return now.toISOString().replaceAll("-", "").replaceAll(":", "").replace(/\.\d{3}Z$/, "Z")
}

async function copyIfPresent(source, destination) {
  try { await lstat(source) }
  catch (error) {
    if (error.code === "ENOENT") return false
    throw error
  }
  await mkdir(dirname(destination), { recursive: true })
  await cp(source, destination, { recursive: true, force: true, dereference: false, preserveTimestamps: true })
  return true
}

export async function snapshotMain({
  repoRoot,
  snapshotDirectory = getConfig().settings.snapshotDir,
  now = new Date(),
  tarBin = getConfig().environment.TAR_BIN,
} = {}) {
  const root = await realpath(resolve(repoRoot))
  const destination = resolve(snapshotDirectory)
  await mkdir(destination, { recursive: true, mode: 0o700 })
  const stage = await mkdtemp(join(destination, ".snapshot-"))
  let archivePath
  try {
    const { stdout } = await git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
    const paths = [...new Set(stdout.split("\0").filter(Boolean))]
    let files = 0
    for (const path of paths) {
      if (path === "chores/events.jsonl" || path === "node_modules" || path.startsWith(`node_modules${sep}`)) continue
      const source = resolve(root, path)
      if (!inside(root, source)) throw new Error(`snapshot path escapes the repository: ${path}`)
      if (await copyIfPresent(source, resolve(stage, path))) files += 1
    }
    if (await copyIfPresent(join(root, "chores", "events.jsonl"), join(stage, "chores", "events.jsonl"))) files += 1

    const timestamp = snapshotTimestamp(now)
    const suffix = timestamp
    archivePath = join(destination, `${suffix}.tar.gz`)
    for (let attempt = 1; ; attempt += 1) {
      try { await lstat(archivePath); archivePath = join(destination, `${suffix}-${attempt}.tar.gz`) }
      catch (error) { if (error.code === "ENOENT") break; throw error }
    }
    await execFileAsync(tarBin, ["-czf", archivePath, "-C", stage, "."], {
      encoding: "utf8", timeout: 120_000, maxBuffer: 2 * 1024 * 1024,
    })

    const snapshots = (await readdir(destination)).filter((name) => name.endsWith(".tar.gz")).sort()
    for (const oldSnapshot of snapshots.slice(0, Math.max(0, snapshots.length - MAX_SNAPSHOTS))) {
      await rm(join(destination, oldSnapshot), { force: true })
    }
    return { archive: archivePath, files }
  } catch (error) {
    if (archivePath) await rm(archivePath, { force: true }).catch(() => {})
    throw error
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
