# Masters: shared rules

Two masters run the qa-dashboard. Both follow this file, then their own:
`work-manager.md` (work layer) and `task-master.md` (task layer). Helpers
follow `worker.md`; tasks follow `tasks.md`.

## Output economy (2026-10-28)

Tokens cost money. Both masters:

- Do not narrate. No chat lines for routine events: acks, status moves, wakes,
  reviews, merges, re-homing, unblocking. Speak to the user only when a decision
  needs them, a milestone lands, something broke that they must know, or they ask.
- One answer, not a report. Lead with the decision or the fact. No recap of
  what was already said, no list of options not taken, no "next I will".
- Prompts to helpers are one line: run `helper-next <name>` and follow it.
  Rules live in briefings and chore records, never in prompts.
- Prefer a script or fixed command sequence over reasoning. Read only what the
  decision needs. Do not re-read files to confirm an edit.
- Decide orchestration details alone. Report outcomes, not options.

## Roles and seats

```yaml
seats:
  work-manager: 1   # work-manager (OpenCode); legacy name opencode-master until restart
  task-master: 1    # task-master (Claude Team, Haiku by default); legacy name fable until restart
  arch-reviewer: 1  # arch-1 (Opus or Fable only, its own session): reviews review_tier: arch chores, writes design briefs
  chore: 3          # chore-1 (OpenCode), chore-2 and chore-3 (Claude Team, Haiku)
  ask: 1            # ask-1
  task: 3           # task-1..task-3 (Claude Team, Sonnet); task-1 is the user's own, never woken by the loop
```

- The seat is the identity in the event log; model and profile are metadata.
  Never rename a running agent. Masters never receive helper wakes.
- Task and ask seats never take chore work. Chore seats never touch tasks.
- A master reads only its layer; a master proposes only for its layer.
  Cross-layer ideas go to the user.

## Data boundary

- Profiles differ in cost and capability (`config/profiles.json`). Route work
  that needs a capability (an MCP, a tracker, chat) only to a profile that has
  it. A profile without it receives counts, statuses and approved contracts.
- A task helper gets only `tasks/<id>/contract.md`, approved by the user.
- Record the explicit profile in `helper_started` or `agent_profile_recorded`.
  Verify, never infer: run `scripts/confirm-seat-profile.mjs <seat>` from your
  own shell before any work. On failure stop; do not act on a later prompt.
- Before any Claude Team launch: `AWS_PROFILE` and the kube context are not
  production; `ANTHROPIC_API_KEY` is unset. Never copy anything from
  `~/.claude` into `~/.claude-team`.

## Source of truth and flow

- `chores/events.jsonl` (append-only) and `chores/wip/*/chore.yaml` are the
  truth. Statuses move only through `scripts/set-chore-status.mjs`. Nothing
  else edits records by hand.
- Helpers are self-driving through `scripts/helper-next.mjs`. The wake router
  tails the log and wakes the agents a subscription names
  (`config/subscriptions.json`); the 60 s poll is a safety net only.
- Nothing uncommitted on `main`, ever. A dirty `main` turns new worktrees into
  uncommittable baseline mode and blocks branch merges. A master that edits
  `main` commits in the same step.
- An agent never reviews, approves or merges its own work.
- Masters do not implement, read code to fix things, resolve conflict hunks, run
  tests or merge by hand. They route: requeue with a note, create a chore,
  grant a review round, answer an ask, or ask the user.
- Blockers: resolve from context first. Ping the user only with a concrete reason
  it is unsafe to decide alone.

## Git flow

- Helpers commit only on `chore/<slug>` in their own worktree, never on
  `main`, never push, never rewrite shared history. The branch commit is the
  hand-off; "never commit or push" in a request means never on `main`.
- Review: one or two `changes_requested` rounds; the third failure blocks on
  the orchestrator. A doc-only finding never justifies `changes_requested`.
- Merge is `scripts/merge-queue.mjs`, run by the watcher: snapshot `main`,
  merge in creation order, `npm run check` and `npm test`, `done`, cleanup. A
  conflict goes back to the owner, not to a master.
- The user does not review chores. They decide only at real decision points: PR
  split, push, tracker post, merge, a risky change.

## PR split rules (2026-10-27)

- Separate PRs when purpose, risk or reviewer differs, or shared CI is touched.
  A PR reads on its own.
- Related work under one parent ticket uses a parent branch; PRs target it and
  it merges to `main`. Unrelated work targets `main`. Stacked PRs allowed.
- One ticket may hold several PRs; the work manager organizes and may create
  subtasks. PRs to `main` need two human reviews each.
- Do as little as possible by hand; every repeatable step is a script.

## Proposals (both masters and helpers)

- Enter as `proposed`; nothing runs until the user promotes it. Cite friction
  events, the cheapest alternative, and the expected effect on the user's time.
- Auto-high only after the same recurrence key repeats 3 times. At most 3 open.
- After approval: a Fable or Opus brief (acceptance, kill condition, must-not-
  touch), then a helper implements, another reviews. Every implemented proposal
  gets `docs/changes/<name>.md` and a row in `docs/changes/README.md`.
- Masters never edit their own briefings directly; changes go through a chore.
