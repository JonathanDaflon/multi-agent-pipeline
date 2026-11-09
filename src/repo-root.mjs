import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { rootEnvironment } from "./core/config.mjs"

// The one place that decides which qa-dashboard checkout a script works on.
// An explicit QA_DASHBOARD_ROOT wins: it must exist and must not be a linked
// worktree. Without it, the main checkout is the parent of the git common dir,
// so a script run from a linked worktree still lands on main, and that inferred
// root must also look like a qa-dashboard checkout. A linked worktree is refused
// either way: a helper must never write its chores/ or events into a worktree copy.
export function resolveRepoRoot(scriptUrl, env = rootEnvironment()) {
  if (env.QA_DASHBOARD_ROOT) {
    const root = resolveEnvRoot(env.QA_DASHBOARD_ROOT)
    refuseLinkedWorktree(root)
    return root
  }
  const scriptRoot = resolve(dirname(fileURLToPath(scriptUrl)), "..")
  const root = mainCheckoutFromGit(scriptRoot)
  validateLayout(root)
  refuseLinkedWorktree(root)
  return root
}

// Keep the path as given: rewriting it (for example through realpath) would change
// the cwd strings that delivery matches agents against.
function resolveEnvRoot(value) {
  const root = resolve(value)
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`QA_DASHBOARD_ROOT does not exist: ${value}`)
  return root
}

function mainCheckoutFromGit(cwd) {
  const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8" }).trim()
  return realpathSync(dirname(commonDir))
}

function validateLayout(root) {
  const wip = join(root, "chores", "wip")
  if (!existsSync(wip) || !statSync(wip).isDirectory()) {
    throw new Error(`not a qa-dashboard checkout: chores/wip is missing in ${root}`)
  }
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  if (pkg.name !== "qa-dashboard") throw new Error(`not a qa-dashboard checkout: package.json name is "${pkg.name}" in ${root}`)
}

// A linked worktree has a .git file; the main checkout has a .git directory.
function refuseLinkedWorktree(root) {
  const dotGit = join(root, ".git")
  if (existsSync(dotGit) && statSync(dotGit).isFile()) {
    throw new Error(`refusing to run on a linked worktree: ${root}. Point QA_DASHBOARD_ROOT at the main checkout.`)
  }
}
