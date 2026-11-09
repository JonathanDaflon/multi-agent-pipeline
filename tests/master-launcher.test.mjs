import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))

async function withFakeCommands(run) {
  const fakeBin = await mkdtemp(join(tmpdir(), "qa-master-launcher-"))
  try {
    await writeFile(join(fakeBin, "node"), "#!/bin/sh\nif [ \"$1\" = \"-e\" ]; then printf '4317'; exit 0; fi\nprintf 'NODE_PROFILE=%s\\n' \"$QA_DASHBOARD_MASTER_PROFILE\"\nprintf 'NODE_ARGS=%s\\n' \"$*\"\n", { mode: 0o700 })
    await writeFile(join(fakeBin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o700 })
    await writeFile(join(fakeBin, "open"), "#!/bin/sh\nprintf 'OPEN_ARGS=%s\\n' \"$*\"\n", { mode: 0o700 })
    await run(fakeBin)
  } finally {
    await rm(fakeBin, { recursive: true, force: true })
  }
}

test("launcher forwards an explicit profile through the default restart and browser-open path", async () => {
  await withFakeCommands(async (fakeBin) => {
    const result = execFileSync(join(repoRoot, "bin", "qa-dashboard"), ["--master-profile=claude-enterprise"], {
      env: { PATH: `${fakeBin}:/usr/bin:/bin`, HOME: "/synthetic/home" },
      encoding: "utf8",
    })
    const lines = result.trim().split("\n")
    assert.equal(lines[0], "NODE_PROFILE=claude-enterprise")
    assert.match(lines[1], /scripts\/qa-dashboard-control\.mjs restart --master-profile=claude-enterprise$/)
    assert.equal(lines[2], "OPEN_ARGS=http://127.0.0.1:4317")
  })
})

test("launcher keeps the default OpenCode profile", async () => {
  await withFakeCommands(async (fakeBin) => {
    const result = execFileSync(join(repoRoot, "bin", "qa-dashboard"), [], {
      env: { PATH: `${fakeBin}:/usr/bin:/bin`, HOME: "/synthetic/home" },
      encoding: "utf8",
    })
    assert.equal(result.trim().split("\n")[0], "NODE_PROFILE=opencode")
    assert.match(result, /scripts\/qa-dashboard-control\.mjs restart --master-profile=opencode/)
    assert.match(result, /OPEN_ARGS=http:\/\/127\.0\.0\.1:4317/)
  })
})

test("explicit --restart also restarts the helper wake watcher", async () => {
  await withFakeCommands(async (fakeBin) => {
    const result = execFileSync(join(repoRoot, "bin", "qa-dashboard"), ["--restart"], {
      env: { PATH: `${fakeBin}:/usr/bin:/bin`, HOME: "/synthetic/home" },
      encoding: "utf8",
    })
    const lines = result.trim().split("\n")
    assert.equal(lines[0], "NODE_PROFILE=opencode")
    assert.match(lines[1], /scripts\/qa-dashboard-control\.mjs restart --master-profile=opencode$/)
    assert.equal(lines[2], "NODE_PROFILE=opencode")
    assert.match(lines[3], /scripts\/helper-wake-restart\.mjs$/)
  })
})

test("launcher accepts QA_DASHBOARD_MASTER_PROFILE", async () => {
  await withFakeCommands(async (fakeBin) => {
    const result = execFileSync(join(repoRoot, "bin", "qa-dashboard"), [], {
      env: {
        PATH: `${fakeBin}:/usr/bin:/bin`,
        HOME: "/synthetic/home",
        QA_DASHBOARD_MASTER_PROFILE: "claude-team",
      },
      encoding: "utf8",
    })
    assert.equal(result.trim().split("\n")[0], "NODE_PROFILE=claude-team")
  })
})

test("launcher dispatches --print-config to the config printer", async () => {
  await withFakeCommands(async (fakeBin) => {
    const result = execFileSync(join(repoRoot, "bin", "qa-dashboard"), ["--print-config"], {
      env: { PATH: `${fakeBin}:/usr/bin:/bin`, HOME: "/synthetic/home" },
      encoding: "utf8",
    })
    assert.match(result, /NODE_ARGS=.*scripts\/print-config\.mjs/)
    assert.doesNotMatch(result, /qa-dashboard-control\.mjs/)
  })
})
