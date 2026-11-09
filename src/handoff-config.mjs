import { readFile } from "node:fs/promises"
import { config as runtimeConfig, getConfig } from "./core/config.mjs"

const REQUIRED_FIELDS = ["profile", "model", "defaultAgentName", "label"]

export async function loadHandoffConfig(configPath) {
  if (!configPath) return Object.freeze({ ...runtimeConfig.handoff })
  let config
  try {
    config = JSON.parse(await readFile(configPath, "utf8"))
  } catch (error) {
    throw new Error(`Could not load handoff config: ${error.message}`)
  }

  for (const field of REQUIRED_FIELDS) {
    if (typeof config?.[field] !== "string" || !config[field].trim()) {
      throw new Error(`Invalid handoff config: ${field} must be a non-empty string`)
    }
  }

  const validated = getConfig({ handoff: config })
  return Object.freeze({
    profile: validated.handoff.profile,
    model: validated.handoff.model,
    defaultAgentName: validated.handoff.defaultAgentName,
    label: validated.handoff.label,
  })
}
