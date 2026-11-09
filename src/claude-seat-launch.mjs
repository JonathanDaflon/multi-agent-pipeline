import { execFile } from "node:child_process"
import { homedir } from "node:os"
import { promisify } from "node:util"
import { claimSeat, parseSeat } from "./core/seats.mjs"
import {
  assertClaudeTeamLaunchSafe, defaultRun, loadMasterProfiles, masterLaunchEnvironment, parsedResult, serializedEnvironment,
} from "./master-profile.mjs"
import { assertClaudeSeatProfile, verifyClaudeEnvironment } from "./seat-profile.mjs"

const execFileAsync = promisify(execFile)
const CLAUDE_PROFILE = "claude-team"

export async function readKubeContext() {
  try {
    const { stdout } = await execFileAsync("kubectl", ["config", "current-context"], { encoding: "utf8", timeout: 5_000 })
    return stdout.trim() || null
  } catch {
    return null
  }
}

// The one way to start a Claude seat. It resolves the profile and its config dir,
// and runs the production-safety check, before any Herdr call.
export async function launchClaudeSeat({
  repoRoot,
  seat,
  model,
  seats,
  anchorPaneId,
  paneDirection = "right",
  home = homedir(),
  stateDir,
  profiles,
  run = defaultRun,
  commandEnv = process.env,
  kubeContext = readKubeContext,
}) {
  const config = profiles || await loadMasterProfiles()
  const profile = config.profiles?.[CLAUDE_PROFILE]
  if (profile?.kind !== "claude") throw new Error(`profile ${CLAUDE_PROFILE} is not a Claude profile`)
  assertClaudeSeatProfile(CLAUDE_PROFILE, profile.configDir)
  if (!parseSeat(seat, seats)) throw new Error(`unknown seat: ${seat}`)
  if (typeof model !== "string" || !model.trim()) throw new Error("seat model is required")
  const seatModel = model.trim()

  const env = { ...commandEnv }
  delete env.ANTHROPIC_API_KEY
  assertClaudeTeamLaunchSafe({ awsProfile: env.AWS_PROFILE, kubectlContext: await kubeContext() })
  const anchor = anchorPaneId || env.HERDR_PANE_ID
  if (env.HERDR_ENV !== "1" || !anchor) throw new Error(`Cannot start seat ${seat}: qa-dashboard must run inside a Herdr-managed pane`)

  const launchEnvironment = await masterLaunchEnvironment(CLAUDE_PROFILE, profile, { home, stateDir, commandEnv: env })
  verifyClaudeEnvironment({ profileName: CLAUDE_PROFILE, configDir: profile.configDir, home, environment: launchEnvironment })

  const split = await run([
    "pane", "split", anchor,
    "--direction", paneDirection,
    "--cwd", repoRoot,
    "--no-focus",
    ...serializedEnvironment(launchEnvironment),
  ], env)
  if (split.error) throw new Error(split.stderr?.trim() || split.error.message || `Herdr could not create a pane for seat ${seat}`)
  const paneId = parsedResult(split.stdout).pane?.pane_id
  if (!paneId) throw new Error(`Herdr did not return the pane id for seat ${seat}`)

  const start = await run([
    "agent", "start", seat, "--kind", "claude", "--pane", paneId, "--timeout", "90000",
    "--", "--model", seatModel, "--permission-mode", "auto",
  ], env, 100_000)
  if (start.error) throw new Error(start.stderr?.trim() || start.error.message || `Herdr could not start seat ${seat}`)

  return claimSeat({
    repoRoot,
    seat,
    paneId,
    profile: CLAUDE_PROFILE,
    model: seatModel,
    seats,
    listAgents: async () => parsedResult((await run(["agent", "list"], env)).stdout).agents || [],
  })
}
