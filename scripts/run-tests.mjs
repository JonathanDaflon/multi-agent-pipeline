#!/usr/bin/env node

import { spawn } from "node:child_process"
import { readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// Tests build their own temp repos. A caller's dashboard settings (the real event
// log, root, ports, secrets, cloud and Claude config) must never reach them, or a
// test run from the merge queue writes synthetic events into the real log.
const SCRUBBED = /^(QA_DASHBOARD_|PROGRESS_|AWS_|KUBECONFIG$|CLAUDE_CONFIG_DIR$|ANTHROPIC_)/

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !SCRUBBED.test(key)))
// The suite runs with a synthetic protected pane so the protection rules are exercised.
env.QA_DASHBOARD_PROTECTED_PANE_ID = "w9:p9"
const files = readdirSync(join(root, "tests")).filter((name) => name.endsWith(".test.mjs")).sort().map((name) => join("tests", name))

const child = spawn(process.execPath, ["--test", ...files], { cwd: root, env, stdio: "inherit" })
child.on("exit", (code, signal) => process.exit(signal ? 1 : code ?? 1))
