import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

const docs = {
  worker: ".claude/skills/chore/agents/worker.md",
  helperAgent: ".claude/skills/helper-agent/SKILL.md",
  chore: ".claude/skills/chore/SKILL.md",
  progressApi: "docs/progress-api.md",
  readme: "README.md",
}

async function read(key) {
  return readFile(new URL(`../${docs[key]}`, import.meta.url), "utf8")
}

test("helper docs describe only the pull loop: no subscription, delivery or ack steps", async () => {
  const worker = await read("worker")
  const helperAgent = await read("helperAgent")
  const chore = await read("chore")
  const progressApi = await read("progressApi")
  assert.doesNotMatch(worker, /--subscriber helper/)
  assert.doesNotMatch(worker, /append its matching `ack`/)
  assert.doesNotMatch(helperAgent, /deliver-progress-events\.mjs` to deliver it/)
  assert.doesNotMatch(helperAgent, /set `assigned` only after/)
  assert.doesNotMatch(chore, /Queue delivery while an agent/)
  assert.doesNotMatch(progressApi, /delivery_sent` means Herdr accepted the prompt/)
})

test("the helper docs name helper-next and the queued-starts rule", async () => {
  for (const key of ["worker", "chore", "progressApi", "readme"]) {
    const text = await read(key)
    assert.match(text, /helper-next/, `${key} must name helper-next`)
  }
  assert.match(await read("readme"), /queued chore\s+starts\s+within\s+one\s+watcher\s+cycle/)
  assert.match(await read("chore"), /\| Agent state \(Herdr\) \| Chore state \|/)
})
