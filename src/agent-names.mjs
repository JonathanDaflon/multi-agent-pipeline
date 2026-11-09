const DEFAULT_ROLES_PATH = new URL("../config/agent-roles.json", import.meta.url)
const ROLE_LABELS = ["work manager", "task master", "reviewer", "implementer", "task", "ask"]
const POOL_RANK = { master: 0, chore: 1, ask: 2, task: 3, other: 4 }
const MASTER_VARIANTS = new Map([["work-manager", "opencode"], ["opencode-master", "opencode"], ["claude-master", null], ["task-master", null]])
// Names a master ran under before the seat rename; they stay valid until the session restarts.
const LEGACY_MASTERS = new Set(["opencode-master", "fable"])

export function parseAgentName(name) {
  if (typeof name !== "string") return { pool: "other", variant: null, number: null, legacy: true }
  if (name === "fable") return { pool: "master", variant: null, number: null, legacy: true }
  if (MASTER_VARIANTS.has(name)) return { pool: "master", variant: MASTER_VARIANTS.get(name), number: null, legacy: LEGACY_MASTERS.has(name) }

  const chore = /^chore-(team-)?([1-9]\d*)$/.exec(name)
  if (chore) return { pool: "chore", variant: chore[1] ? "team" : "opencode", number: Number(chore[2]), legacy: false }

  const numbered = /^(ask|task)-([1-9]\d*)$/.exec(name)
  if (numbered) return { pool: numbered[1], variant: null, number: Number(numbered[2]), legacy: false }

  const legacy = /^(chore|ask|task)-/.exec(name)
  if (legacy) return { pool: legacy[1], variant: null, number: null, legacy: true }

  return { pool: "other", variant: null, number: null, legacy: true }
}

export function poolOf(name) {
  return parseAgentName(name).pool
}

export function displayName(name) {
  const { pool, variant, number, legacy } = parseAgentName(name)
  if (legacy || number === null) return name
  if (pool === "chore") return variant === "team" ? `chore team ${number}` : `chore ${number}`
  if (pool === "ask" || pool === "task") return `${pool} ${number}`
  return name
}

function variantRank(variant) {
  if (variant === "opencode") return 0
  if (variant === "team") return 2
  return 1
}

export function compareAgents(a, b) {
  const pa = parseAgentName(a)
  const pb = parseAgentName(b)
  return POOL_RANK[pa.pool] - POOL_RANK[pb.pool]
    || Number(pa.legacy) - Number(pb.legacy)
    || variantRank(pa.variant) - variantRank(pb.variant)
    || (pa.number ?? Number.MAX_SAFE_INTEGER) - (pb.number ?? Number.MAX_SAFE_INTEGER)
    || (a < b ? -1 : a > b ? 1 : 0)
}

export async function loadAgentRoles(rolesPath = DEFAULT_ROLES_PATH) {
  // Loaded here, not at the top, so the browser bundle can import the pure helpers.
  const { readFile } = await import("node:fs/promises")
  let config
  try {
    config = JSON.parse(await readFile(rolesPath, "utf8"))
  } catch (error) {
    throw new Error(`Could not load agent roles: ${error.message}`)
  }
  return validateAgentRoles(config)
}

export function validateAgentRoles(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Invalid agent roles: config must be an object")
  for (const key of Object.keys(config)) {
    if (key !== "names" && key !== "patterns") throw new Error(`Invalid agent roles: unknown key ${key}`)
  }
  if (!Array.isArray(config.names) || !Array.isArray(config.patterns)) {
    throw new Error("Invalid agent roles: names and patterns must be arrays")
  }

  const names = []
  const seenNames = new Set()
  for (const entry of config.names) {
    if (typeof entry?.name !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(entry.name)) {
      throw new Error(`Invalid agent roles: name ${JSON.stringify(entry?.name)} is not a valid agent name`)
    }
    checkRole(entry.role)
    if (seenNames.has(entry.name)) throw new Error(`Invalid agent roles: duplicate name ${entry.name}`)
    seenNames.add(entry.name)
    names.push(Object.freeze({ name: entry.name, role: entry.role }))
  }

  const patterns = []
  const seenPatterns = new Set()
  for (const entry of config.patterns) {
    if (typeof entry?.pattern !== "string" || !/^[a-z0-9-]*\*[a-z0-9*-]*$/.test(entry.pattern)) {
      throw new Error(`Invalid agent roles: pattern ${JSON.stringify(entry?.pattern)} must be lowercase letters, digits, hyphens and *`)
    }
    checkRole(entry.role)
    if (seenPatterns.has(entry.pattern)) throw new Error(`Invalid agent roles: duplicate pattern ${entry.pattern}`)
    seenPatterns.add(entry.pattern)
    patterns.push(Object.freeze({ pattern: entry.pattern, role: entry.role }))
  }

  return Object.freeze({ names: Object.freeze(names), patterns: Object.freeze(patterns) })
}

function checkRole(role) {
  if (!ROLE_LABELS.includes(role)) throw new Error(`Invalid agent roles: unknown role ${JSON.stringify(role)}`)
}

function patternToRegExp(pattern) {
  const body = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")
  return new RegExp(`^${body}$`)
}

export function agentRole(name, config) {
  const exact = config.names.find((entry) => entry.name === name)
  if (exact) return exact.role
  const pattern = config.patterns.find((entry) => patternToRegExp(entry.pattern).test(name))
  return pattern ? pattern.role : null
}

export function withNamingFields(entry, roles) {
  const parsed = parseAgentName(entry.name)
  return {
    ...entry,
    pool: parsed.pool,
    number: parsed.number,
    display: displayName(entry.name),
    role: agentRole(entry.name, roles),
  }
}
