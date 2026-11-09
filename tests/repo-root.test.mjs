import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { after, test } from "node:test"
import { resolveRepoRoot } from "../src/repo-root.mjs"

const TMP = realpathSync(mkdtempSync(join(tmpdir(), "repo-root-")))
after(() => rmSync(TMP, { recursive: true, force: true }))

function makeCheckout(dir, { name = "qa-dashboard", wip = true } = {}) {
  mkdirSync(dir, { recursive: true })
  if (wip) {
    mkdirSync(join(dir, "chores", "wip"), { recursive: true })
    writeFileSync(join(dir, "chores", "wip", ".keep"), "") // git does not track empty directories
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name }))
  return dir
}

function makeGitCheckout(dir, options) {
  makeCheckout(dir, options)
  const git = (...args) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd: dir, stdio: "ignore" })
  git("init", "-q")
  git("add", "-A")
  git("commit", "-q", "-m", "fixture")
  return git
}

const scriptIn = (root) => pathToFileURL(join(root, "scripts", "example.mjs")).href

test("explicit QA_DASHBOARD_ROOT accepts an existing directory, even without the qa-dashboard layout", () => {
  const bare = join(TMP, "bare")
  mkdirSync(bare)
  assert.equal(resolveRepoRoot(scriptIn(bare), { QA_DASHBOARD_ROOT: bare }), bare)
  const valid = makeCheckout(join(TMP, "valid"))
  assert.equal(resolveRepoRoot(scriptIn(valid), { QA_DASHBOARD_ROOT: valid }), valid)
})

test("explicit QA_DASHBOARD_ROOT refuses a path that does not exist", () => {
  assert.throws(() => resolveRepoRoot(scriptIn(TMP), { QA_DASHBOARD_ROOT: join(TMP, "missing") }), /QA_DASHBOARD_ROOT does not exist/)
})

test("explicit QA_DASHBOARD_ROOT refuses a linked worktree", () => {
  const main = join(TMP, "linked-main")
  const git = makeGitCheckout(main)
  const worktree = join(TMP, "linked-wt")
  git("worktree", "add", "--detach", worktree)
  assert.throws(() => resolveRepoRoot(scriptIn(worktree), { QA_DASHBOARD_ROOT: worktree }), /refusing to run on a linked worktree/)
})

test("inferred root refuses a git checkout without chores/wip", () => {
  const dir = join(TMP, "inferred-no-wip")
  makeGitCheckout(dir, { wip: false })
  assert.throws(() => resolveRepoRoot(scriptIn(dir), {}), /chores\/wip is missing/)
})

test("inferred root refuses a git checkout whose package is not qa-dashboard", () => {
  const dir = join(TMP, "inferred-other-package")
  makeGitCheckout(dir, { name: "something-else" })
  assert.throws(() => resolveRepoRoot(scriptIn(dir), {}), /package.json name is "something-else"/)
})

test("inferred root from a script inside a linked worktree resolves to the main checkout", () => {
  const main = join(TMP, "git-main")
  const git = makeGitCheckout(main)
  const worktree = join(TMP, "git-wt")
  git("worktree", "add", "--detach", worktree)
  assert.equal(resolveRepoRoot(scriptIn(worktree), {}), main)
})

test("inferred root from a script in the main checkout resolves to itself", () => {
  const main = join(TMP, "git-self")
  makeGitCheckout(main)
  assert.equal(resolveRepoRoot(scriptIn(main), {}), main)
})
