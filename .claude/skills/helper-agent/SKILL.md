---
name: helper-agent
description: Dispatch a chore to a visible Herdr OpenCode agent.
---

# Helper agent

Run this skill in the chore task master session. Never use `functions.subagent`
or another hidden helper for a chore.

Started helpers are self-driving. Each runs `scripts/helper-next.mjs
<agent-name>` in a loop, takes queued chores in FIFO order, reviews and merges
other helpers' work, and goes idle without exiting. A helper never reviews,
approves, or merges work it submitted. See
`.claude/skills/chore/agents/worker.md`.

The worktree command reports `mode: branch` or `mode: baseline`. In branch
mode, the worker commits with `scripts/commit-chore.mjs` before submitting.
Baseline mode keeps the staged-copy workflow until the user approves the one-time
baseline commit. Workers never commit on main or push. The merge queue handles
reviewed branch work; it runs without an AI helper when the watcher is active.

## Required input

- `profile`: fixed value `opencode`.
- `model`: exact model from the approved OpenCode handoff. Current value:
  `openai/gpt-6-luna`.
- `worker_briefing_path`: worker briefing file.
- `task_contract`: task, scope, allowed tools, and output contract.
- `chore_folder_path`: existing chore folder.
- `worktree_path`: absolute chore worktree path when the chore uses one.

Ask the user in the task master session if an input is missing. Do not choose a
model or profile default.

The worker's reply stays in its Herdr conversation. It does not return to the
task master session automatically. Read it with
`scripts/read-dashboard.mjs --helper <agent-name>`. If the worker needs a
decision, resolve it in the task master and answer through
`herdr agent prompt <agent-name> <message>`. The worker replies in that same
visible conversation. Do not wait in the foreground.

Herdr profile and cwd do not enforce tool security. Actual tool access depends
on host configuration. Do not claim these values grant or restrict tools.
