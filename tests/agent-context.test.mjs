import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { claudeProjectDir, contextFromUsage, contextLevel, contextPercent, contextWindowFor, latestClaudeUsage, readClaudeContext, readOpenCodeContext } from "../src/agent-context.mjs"
import { contextRowModel } from "../src/agent-menu.mjs"

test("percent is input plus both cache counts over the window, one decimal", () => {
  assert.equal(contextPercent({ input: 50_000, cacheCreation: 10_000, cacheRead: 40_000 }), 50)
  assert.equal(contextPercent({ input: 1, window: 200_000 }), 0)
  assert.equal(contextPercent({ input: 56_000, window: 200_000 }), 28)
})

test("levels break at 40, 60 and 80 with inclusive upper bounds", () => {
  assert.equal(contextLevel(0), "green")
  assert.equal(contextLevel(40), "green")
  assert.equal(contextLevel(40.1), "yellow")
  assert.equal(contextLevel(60), "yellow")
  assert.equal(contextLevel(60.1), "orange")
  assert.equal(contextLevel(80), "orange")
  assert.equal(contextLevel(80.1), "red")
})

test("a model id with 1m uses the 1,000,000 window, anything else 200,000", () => {
  assert.equal(contextWindowFor("claude-opus-5-5[1m]"), 1_000_000)
  assert.equal(contextWindowFor("claude-sonnet-5-5"), 200_000)
  assert.equal(contextWindowFor(""), 200_000)
  assert.deepEqual(contextFromUsage({ input: 100_000, window: 1_000_000 }), { percent: 10, level: "green", tokens: 100_000, window: 1_000_000 })
})

test("project directory name replaces every non-alphanumeric character", () => {
  assert.equal(claudeProjectDir("/Users/me/app.v2"), "-Users-me-app-v2")
})

test("latest assistant usage is read from the end and keeps numbers and model only", () => {
  const text = [
    JSON.stringify({ type: "assistant", message: { role: "assistant", usage: { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3 }, model: "claude-sonnet-5-5", content: "old secret text" } }),
    JSON.stringify({ type: "user", message: { role: "user", content: "question" } }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30 }, model: "claude-opus-5-5[1m]", content: "reply text" } }),
    "",
  ].join("\n")
  assert.deepEqual(latestClaudeUsage(text), { input: 10, cacheCreation: 20, cacheRead: 30, model: "claude-opus-5-5[1m]" })
})

function fakeFs(files) {
  return {
    async readdir(dir) {
      const names = Object.keys(files).filter((path) => path.startsWith(`${dir}/`)).map((path) => path.slice(dir.length + 1))
      if (!names.length) throw Object.assign(new Error("missing"), { code: "ENOENT" })
      return names
    },
    async stat(path) {
      if (!(path in files)) throw Object.assign(new Error("missing"), { code: "ENOENT" })
      return { mtimeMs: files[path].mtimeMs }
    },
    async readFile(path) {
      return files[path].text
    },
  }
}

const transcript = (input, model = "claude-sonnet-5-5") => JSON.stringify({
  type: "assistant",
  message: { role: "assistant", model, usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
})

test("claude context uses the newest transcript in the cwd project directory across config dirs", async () => {
  const cwd = "/Users/me/app"
  const dir = join("/cfg/team", "projects", "-Users-me-app")
  const other = join("/cfg/enterprise", "projects", "-Users-me-app")
  const fs = fakeFs({
    [join(dir, "old.jsonl")]: { mtimeMs: 100, text: transcript(5_000) },
    [join(dir, "new.jsonl")]: { mtimeMs: 300, text: transcript(56_000) },
    [join(other, "stale.jsonl")]: { mtimeMs: 200, text: transcript(190_000) },
    [join(dir, "notes.txt")]: { mtimeMs: 999, text: transcript(199_000) },
  })
  const context = await readClaudeContext({ configDirs: ["/cfg/team", "/cfg/enterprise"], cwd, fs })
  assert.deepEqual(context, { percent: 28, level: "green", tokens: 56_000, window: 200_000 })
})

test("claude context has no data when no transcript matches the cwd or none has usage", async () => {
  const fs = fakeFs({ [join("/cfg/team", "projects", "-elsewhere", "a.jsonl")]: { mtimeMs: 1, text: transcript(10) } })
  assert.equal(await readClaudeContext({ configDirs: ["/cfg/team"], cwd: "/Users/me/app", fs }), null)
  const empty = fakeFs({ [join("/cfg/team", "projects", "-Users-me-app", "a.jsonl")]: { mtimeMs: 1, text: "{}\n" } })
  assert.equal(await readClaudeContext({ configDirs: ["/cfg/team"], cwd: "/Users/me/app", fs: empty }), null)
  assert.equal(await readClaudeContext({ configDirs: ["/cfg/team"], cwd: "", fs }), null)
})

test("opencode context reads the newest session for the cwd with the default window and escapes quotes", async () => {
  const calls = []
  const run = async (command, args) => {
    calls.push({ command, args })
    return { stdout: "40000|10000|10000\n" }
  }
  const context = await readOpenCodeContext("/db/opencode.db", "/Users/me/it's here", { run })
  assert.deepEqual(context, { percent: 30, level: "green", tokens: 60_000, window: 200_000 })
  assert.equal(calls[0].command, "sqlite3")
  assert.ok(calls[0].args.includes("/db/opencode.db"))
  assert.match(calls[0].args.at(-1), /directory='\/Users\/me\/it''s here'/)
})

test("opencode context has no data when the query returns no assistant row or fails", async () => {
  assert.equal(await readOpenCodeContext("/db/opencode.db", "/Users/me/app", { run: async () => ({ stdout: "" }) }), null)
  assert.equal(await readOpenCodeContext("/db/opencode.db", "/Users/me/app", { run: async () => { throw new Error("no db") } }), null)
  assert.equal(await readOpenCodeContext("/db/opencode.db", "", { run: async () => ({ stdout: "1|2|3" }) }), null)
})

test("row model hides the fill and text without data and never shows 0% for missing data", () => {
  assert.equal(contextRowModel(null), null)
  assert.equal(contextRowModel({ percent: NaN, level: "green" }), null)
  assert.deepEqual(contextRowModel({ percent: 28, level: "green", tokens: 56_000, window: 200_000 }), { width: "28%", level: "green" })
  assert.deepEqual(contextRowModel({ percent: 82.4, level: "red" }), { width: "82.4%", level: "red" })
  assert.deepEqual(contextRowModel({ percent: 140, level: "red" }), { width: "100%", level: "red" })
})

test("a missing claude token count is null, never zero, and an older complete entry is not used", () => {
  const complete = JSON.stringify({ message: { role: "assistant", model: "claude-sonnet-5-5", usage: { input_tokens: 9, cache_creation_input_tokens: 9, cache_read_input_tokens: 9 } } })
  const missingCache = JSON.stringify({ message: { role: "assistant", model: "claude-sonnet-5-5", usage: { input_tokens: 5, cache_read_input_tokens: 5 } } })
  assert.equal(latestClaudeUsage([complete, missingCache].join("\n")), null)
  assert.equal(latestClaudeUsage(JSON.stringify({ message: { role: "assistant", usage: { cache_creation_input_tokens: 1, cache_read_input_tokens: 1 } } })), null)
  assert.equal(latestClaudeUsage(JSON.stringify({ message: { role: "assistant", usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } })).input, 0)
})

test("opencode NULL token columns are no data, while real zeros still show 0%", async () => {
  assert.equal(await readOpenCodeContext("/db/opencode.db", "/Users/me/app", { run: async () => ({ stdout: "||\n" }) }), null)
  assert.equal(await readOpenCodeContext("/db/opencode.db", "/Users/me/app", { run: async () => ({ stdout: "40000||10000\n" }) }), null)
  assert.deepEqual(await readOpenCodeContext("/db/opencode.db", "/Users/me/app", { run: async () => ({ stdout: "0|0|0\n" }) }), { percent: 0, level: "green", tokens: 0, window: 200_000 })
})

test("two Claude sessions in one cwd each read their own transcript, not the newest", async () => {
  const dir = join("/cfg/team", "projects", "-Users-me-app")
  const fs = fakeFs({
    [join(dir, "session-a.jsonl")]: { mtimeMs: 100, text: transcript(56_000) },
    [join(dir, "session-b.jsonl")]: { mtimeMs: 900, text: transcript(140_000) },
  })
  const a = await readClaudeContext({ configDirs: ["/cfg/team"], cwd: "/Users/me/app", sessionId: "session-a", fs })
  const b = await readClaudeContext({ configDirs: ["/cfg/team"], cwd: "/Users/me/app", sessionId: "session-b", fs })
  assert.equal(a.percent, 28)
  assert.equal(b.percent, 70)
  assert.equal((await readClaudeContext({ configDirs: ["/cfg/team"], cwd: "/Users/me/app", sessionId: "missing", fs })), null)
})

const OPENCODE_SCHEMA = `
  create table session (id text primary key, directory text, time_updated integer);
  create table session_v2 (id text primary key, directory text not null, time_updated integer);
  create table message (id text primary key, session_id text, time_created integer, data text);
  create table session_message (id text primary key, session_id text, type text, seq integer,
    time_created integer, time_updated integer, data text);
  create unique index session_message_session_seq_idx on session_message (session_id, seq);
  create index session_message_session_type_seq_idx on session_message (session_id, type, seq);
`

// A fixture database built with the real sqlite3 binary, removed after the callback.
async function withOpenCodeDb(rows, run) {
  const dir = await mkdtemp(join(tmpdir(), "qa-opencode-db-"))
  const dbPath = join(dir, "opencode.db")
  try {
    execFileSync("sqlite3", [dbPath, OPENCODE_SCHEMA + rows])
    return await run(dbPath)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const assistantRow = (id, seq, input, read, write) => `insert into session_message values
  ('${id}', 'ses_a', 'assistant', ${seq}, ${seq}, ${seq},
  '{"role":"assistant","tokens":{"input":${input},"cache":{"read":${read},"write":${write}}}}');`

test("two OpenCode sessions in one directory each read their own newest assistant tokens", async () => {
  const rows = `
    insert into session values ('ses_a', '/Users/me/app', 2), ('ses_b', '/Users/me/app', 9);
    ${assistantRow("a1", 1, 1000, 1000, 0)}
    ${assistantRow("a2", 2, 56000, 0, 0)}
    insert into session_message values ('b1', 'ses_b', 'assistant', 1, 1, 1,
      '{"role":"assistant","tokens":{"input":140000,"cache":{"read":0,"write":0}}}');`
  await withOpenCodeDb(rows, async (dbPath) => {
    const a = await readOpenCodeContext(dbPath, "/Users/me/app", { sessionId: "ses_a" })
    const b = await readOpenCodeContext(dbPath, "/Users/me/app", { sessionId: "ses_b" })
    assert.equal(a.percent, 28)
    assert.equal(b.percent, 70)
  })
})

test("an unknown or invalid session id falls back to the directory, and the session lookup stays indexed", async () => {
  const rows = `
    insert into session values ('ses_a', '/Users/me/app', 2);
    insert into message values ('m1', 'ses_a', 1, '{"role":"assistant","tokens":{"input":56000,"cache":{"read":0,"write":0}}}');
    ${assistantRow("a1", 1, 1000, 0, 0)}`
  await withOpenCodeDb(rows, async (dbPath) => {
    const fallback = await readOpenCodeContext(dbPath, "/Users/me/app", { sessionId: "ses_missing" })
    assert.equal(fallback.percent, 28)
    const invalid = await readOpenCodeContext(dbPath, "/Users/me/app", { sessionId: "x'; drop table session; --" })
    assert.equal(invalid.percent, 28)
    const plan = execFileSync("sqlite3", ["-readonly", dbPath,
      "explain query plan select json_extract(data,'$.tokens.input') from session_message where session_id='ses_a' and type='assistant' order by seq desc limit 1"], { encoding: "utf8" })
    assert.match(plan, /USING INDEX/)
    assert.doesNotMatch(plan, /SCAN session_message/)
  })
})

test("a known session with no assistant row gives no data, and never falls back to its directory", async () => {
  const rows = `
    insert into session values ('ses_a', '/Users/me/app', 2);
    insert into session_v2 values ('ses_c', '/Users/me/app', 9);
    insert into message values ('m1', 'ses_a', 1, '{"role":"assistant","tokens":{"input":56000,"cache":{"read":0,"write":0}}}');
    ${assistantRow("a1", 1, 1000, 0, 0)}`
  await withOpenCodeDb(rows, async (dbPath) => {
    assert.equal(await readOpenCodeContext(dbPath, "/Users/me/app", { sessionId: "ses_c" }), null)
    assert.equal((await readOpenCodeContext(dbPath, "/Users/me/app", { sessionId: "ses_missing" })).percent, 28)
  })
})
