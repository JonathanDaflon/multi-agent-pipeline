import { execFile } from "node:child_process"
import { access, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { loadHandoffConfig } from "./handoff-config.mjs"
import { setFields } from "./core/chore-record.mjs"
import { getConfig } from "./core/config.mjs"

const execFileAsync = promisify(execFile)
const FALLBACK_HANDOFF = Object.freeze({ profile: "opencode", model: "openai/gpt-6-luna" })
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/
const DEFAULT_POLICY = Object.freeze({
  allowed_profiles: ["opencode", "claude-team", "claude-enterprise"],
  review_policy: "doc-only findings do not block",
  addendum: "",
  review_tier: "normal",
})

export function newChoreUsage() {
  return "Usage: scripts/new-chore.mjs <slug> [--depends <slug>]... [--profiles <a,b>] [--review-policy <text>] [--addendum <text>] [--review-tier normal|arch] --request <text>"
}

export function parseNewChoreArgs(args) {
  const [slug, ...rest] = args
  if (!slug || !SLUG_PATTERN.test(slug) || slug.length > 64) throw new Error(newChoreUsage())
  const depends_on = []
  const policy = { ...DEFAULT_POLICY }
  while (rest[0] === "--depends") {
    const dependency = rest[1]
    if (!dependency || !SLUG_PATTERN.test(dependency) || dependency === slug) throw new Error(newChoreUsage())
    if (!depends_on.includes(dependency)) depends_on.push(dependency)
    rest.splice(0, 2)
  }
  while (["--profiles", "--review-policy", "--addendum", "--review-tier"].includes(rest[0])) {
    const flag = rest[0]
    const value = rest[1]
    if (value === undefined || CONTROL_CHARACTERS.test(value)) throw new Error(newChoreUsage())
    if (flag === "--review-tier" && !["normal", "arch"].includes(value)) throw new Error(newChoreUsage())
    if (flag === "--review-tier") policy.review_tier = value
    if (flag === "--profiles") policy.allowed_profiles = value.split(",").map((profile) => profile.trim()).filter(Boolean)
    if (flag === "--review-policy") policy.review_policy = value
    if (flag === "--addendum") policy.addendum = value
    rest.splice(0, 2)
  }
  if (!policy.allowed_profiles.length) throw new Error(newChoreUsage())
  const [flag, ...requestParts] = rest
  const request = requestParts.join(" ").trim()
  if (flag !== "--request" || !request || CONTROL_CHARACTERS.test(request)) throw new Error(newChoreUsage())
  return { slug, request: request.replace(/\r\n?/g, "\n").replace(/\t/g, "  "), depends_on, policy }
}

export function renderChoreRecord(skeleton, request, handoff, dependsOn = [], policy = DEFAULT_POLICY) {
  let result = setFields(skeleton, { request, profile: handoff.profile, model: handoff.model })
  if (!/^status: queued$/m.test(result)) throw new Error("Chore skeleton must start in queued status")
  if (!/^created_at: "[^"\r\n]+"$/m.test(result)) throw new Error("Chore skeleton must include its created_at timestamp")
  result = setFields(result, {
    allowed_profiles: policy.allowed_profiles,
    review_policy: policy.review_policy,
    addendum: policy.addendum,
    review_tier: policy.review_tier,
  })
  if (dependsOn.length) result = setFields(result, { depends_on: dependsOn })
  return result
}

export async function newChore({
  args,
  repoRoot,
  environment = getConfig({ root: repoRoot || process.cwd() }).environment,
  handoff,
  startChore,
  handoffPath = join(repoRoot, "config", "handoff.json"),
  skeletonPath = join(repoRoot, "chores", "chore-skeleton.yaml"),
  accessFile = access,
  readText = readFile,
  writeText = writeFile,
  renameFile = rename,
  removeFile = unlink,
} = {}) {
  const root = resolve(repoRoot)
  const parsed = parseNewChoreArgs(args || [])
  let handoffValues = handoff
  if (!handoffValues) {
    try {
      await accessFile(handoffPath)
      handoffValues = await loadHandoffConfig(handoffPath)
    } catch (error) {
      if (error.code !== "ENOENT") throw error
      handoffValues = FALLBACK_HANDOFF
    }
  }
  const create = startChore || (async (slug) => {
    const startScript = fileURLToPath(new URL("../scripts/start-chore.sh", import.meta.url))
    const { stdout } = await execFileAsync("/bin/sh", [startScript, slug], {
      cwd: root,
      env: { ...environment, QA_DASHBOARD_ROOT: root },
      encoding: "utf8",
      timeout: 15_000,
    })
    return stdout.trim()
  })
  const choreDirectory = resolve(await create(parsed.slug))
  const relativeDirectory = relative(root, choreDirectory)
  if (!relativeDirectory || relativeDirectory.startsWith("..")) throw new Error("Chore setup script returned a path outside the repository")
  const chorePath = join(choreDirectory, "chore.yaml")
  const skeleton = await readText(chorePath, "utf8")
  const output = renderChoreRecord(skeleton, parsed.request, handoffValues, parsed.depends_on, parsed.policy)
  const temporaryPath = join(choreDirectory, `.chore.yaml.${process.pid}.tmp`)
  try {
    await writeText(temporaryPath, output, { encoding: "utf8", flag: "wx", mode: 0o644 })
    await renameFile(temporaryPath, chorePath)
  } catch (error) {
    await removeFile(temporaryPath).catch(() => {})
    throw error
  }
  const createdAt = output.match(/^created_at: "([^\"]+)"$/m)?.[1]
  return {
    slug: parsed.slug,
    chore_path: relative(root, chorePath),
    created_at: createdAt,
    depends_on: parsed.depends_on,
    policy: parsed.policy,
    ...handoffValues,
  }
}
