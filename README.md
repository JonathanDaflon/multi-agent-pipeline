# qa-dashboard

A local dashboard and chore pipeline for coordinating coding agents that run in
Herdr panes. It binds to `127.0.0.1` and does not accept
network connections.

## What it does

- **Agent rail.** Shows every Herdr agent, its seat, profile, model, context
  usage and current work.
- **Chore pipeline.** Small units of work (`chores/wip/<slug>/chore.yaml`) move
  through `queued` → `in_progress` → `needs_review` → `reviewed` → `done`. Each
  chore gets its own Git worktree, a different agent reviews it, and a merge
  queue lands it on `main` after checks pass.
- **Event log.** `chores/events.jsonl` is an append-only log of asks, progress,
  blockers and completions. The dashboard and the wake router read it.
- **Wake router.** A detached watcher prompts idle helpers when they have
  work, and wakes the master only for blockers and decisions.
- **Usage pills.** Local OpenCode and Claude usage, read from local data only.

## Start

```sh
pnpm install
./bin/qa-dashboard
```

Node.js 20.19 or newer is required. Herdr must be running.

At startup, the named master agents start in split panes of the existing Herdr
tab. Startup does not create new workspaces or tabs.

## Master agent

The default master profile is `opencode`. Select a profile with
`./bin/qa-dashboard --master-profile=<profile>` or
`QA_DASHBOARD_MASTER_PROFILE=<profile>`. Profiles are defined in
`config/profiles.json`; seats in `config/seats.json`; role names in
`config/agent-roles.json`.

Set `QA_DASHBOARD_MASTER_AGENT_NAME` to override the protected master agent
name. Do not copy settings or credentials between Claude profiles.

## Chore workflow

Chore requests live in `chores/wip/<slug>/chore.yaml` (template:
`chores/chore-skeleton.yaml`). Use `node scripts/helper-next.mjs <agent-name>`
to get the next action and exact commands. Do not edit chore status fields by
hand.

A reviewer can send work back as `changes_requested` with a reason, at most
twice; the author reworks it in the same worktree and resubmits. A third failed
review blocks the chore on the task master. A chore can also be `blocked` or
`cancelled`. The submitter cannot review or merge its own work. A queued chore
starts within one watcher cycle: helpers pull their next action from
`helper-next`, and nothing is pushed to them.

Up to three chores run in parallel by default. Set
`QA_DASHBOARD_MAX_PARALLEL_CHORES` to `1`, `2`, or `3` to change the limit.
Blocked chores do not use a parallel slot.

- `scripts/new-chore.mjs <slug> --request ...` creates a chore.
- `scripts/set-chore-status.mjs` changes an allowed status and appends an event.
- `scripts/create-chore-worktree.mjs <slug>` creates `chore/<slug>` from a clean
  committed main. Until the one-time baseline commit exists, it reports
  `mode: baseline` and keeps the staged-copy flow.
- In branch mode, helpers commit with
  `scripts/commit-chore.mjs <slug> --agent <name>`. A different helper reviews
  `git diff main...chore/<slug>`.
- The watcher runs `src/flow/merge-queue.mjs` for reviewed chores. It snapshots
  main, merges in creation order, runs checks, and cleans up after success.
  Conflicts or failing checks leave main unchanged and block the chore.
- `scripts/merge-chore-worktree.mjs <slug>` is a manual wrapper for that queue.

Helpers never commit on main, push, or reset a chore worktree.

## Event log

Use `/publish` to add asks, progress, blockers, and completion events. It
resolves identity from Herdr or `PUBLISH_AGENT`, validates the event, and
prints its `event_id`. Read events with `scripts/read-progress-events.mjs`.
Keep summaries short; never include credentials or personal data.

To install the Claude skill and OpenCode command, preview with
`node scripts/install-publish.mjs` and copy with `--apply`.

The watcher checks Herdr every 60 seconds by default and backs off to five
minutes when nothing changes. A CPU guard skips cycles when one-minute load per
CPU is above 0.8. It prompts eligible idle helpers only and never prompts the
master. PID, state and log files live in `~/.local/state/qa-dashboard/`.

## Configuration

See [`docs/config.md`](docs/config.md). Print the effective configuration with
`./bin/qa-dashboard --print-config`.

## Checks

```sh
npm run check
npm test
```
