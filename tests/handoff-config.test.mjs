import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { loadHandoffConfig } from "../src/handoff-config.mjs"

test("loads the tracked default handoff config", async () => {
  const tracked = JSON.parse(await readFile(new URL("../config/handoff.json", import.meta.url), "utf8"))
  assert.deepEqual(await loadHandoffConfig(), {
    profile: tracked.profile,
    model: tracked.model,
    defaultAgentName: tracked.defaultAgentName,
    label: tracked.label,
  })
})
