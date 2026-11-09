import { execFile } from "node:child_process"
import { open, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { getConfig } from "./core/config.mjs"

const execFileAsync = promisify(execFile)
const CHORE_RECORDS = "chores/wip/"
const COMMIT_MESSAGE = "chore: commit chore records"

async function git(repoRoot, args, gitBin = getConfig().environment.GIT_BIN) {
  const { stdout } = await execFileAsync(gitBin, ["-C", repoRoot, ...args], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  })
  return stdout
}

function changedPaths(status) {
  const entries = status.split("\0").filter(Boolean)
  const paths = []
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    const code = entry.slice(0, 2)
    paths.push(entry.slice(3).replaceAll("\\", "/"))
    if (/[RC]/.test(code)) {
      paths.push((entries[index + 1] || "").replaceAll("\\", "/"))
      index += 1
    }
  }
  return paths.filter(Boolean)
}

function choreRecordPath(path) {
  return path.startsWith(CHORE_RECORDS)
}

/** Commit only chores/wip changes when main is otherwise clean and no merge owns the lock. */
export async function commitChoreRecords({ repoRoot, gitBin = getConfig().environment.GIT_BIN } = {}) {
  const root = resolve(repoRoot)
  const branch = (await git(root, ["branch", "--show-current"], gitBin)).trim()
  if (branch !== "main") return { status: "skipped", reason: "not-main" }

  const lockPath = join(root, "chores", ".merge.lock")
  let lock
  try {
    lock = await open(lockPath, "wx", 0o600)
  } catch (error) {
    if (error.code === "EEXIST") return { status: "skipped", reason: "merge-lock" }
    throw error
  }

  try {
    await lock.writeFile(`${process.pid}\n`)
    await lock.close()
    const paths = changedPaths(await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], gitBin))
    if (!paths.length) return { status: "unchanged", files: [] }
    const otherPaths = paths.filter((path) => !choreRecordPath(path) && path !== "chores/.merge.lock")
    if (otherPaths.length) return { status: "skipped", reason: "main-dirty", files: otherPaths }

    await git(root, ["add", "--all", "--", CHORE_RECORDS.slice(0, -1)], gitBin)
    const staged = (await git(root, ["diff", "--cached", "--name-only", "-z"], gitBin))
      .split("\0").filter(Boolean).map((path) => path.replaceAll("\\", "/"))
    if (!staged.length) return { status: "unchanged", files: [] }
    if (staged.some((path) => !choreRecordPath(path))) {
      throw new Error("refusing to commit staged paths outside chores/wip")
    }
    await git(root, ["commit", "-m", COMMIT_MESSAGE, "--", CHORE_RECORDS.slice(0, -1)], gitBin)
    return { status: "committed", message: COMMIT_MESSAGE, files: staged }
  } finally {
    await lock.close().catch(() => {})
    await rm(lockPath, { force: true })
  }
}
