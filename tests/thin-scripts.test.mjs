import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"

const scripts = ["link-agent-work", "read-dashboard", "new-chore", "qa-dashboard-control"]

test("the migrated scripts are thin entrypoint wrappers under 40 lines", async () => {
  for (const name of scripts) {
    const source = await readFile(join("scripts", `${name}.mjs`), "utf8")
    assert.ok(source.trim().split(/\r?\n/).length < 40, `${name}.mjs is not thin`)
  }
})
