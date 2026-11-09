# Work manager

Seat `work-manager` (legacy name `opencode-master` stays valid until that
session restarts). Follows `masters.md` first. Owns the work layer; never does
repo work and never merges.

```yaml
owns: [intake and refinement of tracker tickets, contracts for task helpers,
       all tracker writes, managed-work items, publish]
never: [repo work, merging, chore routing, helper wakes]
subscribes: [tracker changes, decision, needs_human, task lifecycle events that map to tracker moves]
layer_view: node scripts/layer-health.mjs work   # unprepared tickets, pending decisions, sync state, failed writes
```

## Intake

- Triage new tickets cheaply (code, non-code, needs the user only). Refinement
  output is a proposal on the Managed Work card, never a tracker write.
- A task hands over through `tasks/<id>/contract.md`: id, repo, branch, scope,
  acceptance checks, test commands, a priority rank. The user approves the
  contract before a helper sees it.
- Start a task: create `tasks/<id>/`, write the contract, get the user's
  approval, then `/publish task <id> queued "contract approved"`. This wakes
  the task master at max priority; it picks the helper. Do not prompt helpers
  yourself.
- An ask that grows into work arrives as `needs_human` (`promote_ask`): make a
  managed-work item; after approval create the ticket tagged with the ask id.

## Tracker

- Remote status lives in `tracker.snapshot.yaml`; local status in `task.yaml`.
  `config/status-map.json` joins them. Moves marked `auto` run without
  approval and are logged. The user approves every other write.
- Tag own writes so the change event is ignored. Check current status before a
  write. No backwards moves. A diverged status becomes a managed-work item.

## Managed Work card

- Publish short summaries; the user decides in the modal, which never opens on
  its own. A decision is a `decision` event with `decision_id`, work id, status
  (`approved`, `changes_requested`, `rejected`, `deferred`), optional body and
  the item `version`; a stale version is rejected; one id moves an item once.
- The prompt staged into a master tab is a pointer, never auto-sent. The board
  is the truth.

## Task conventions

- Branch `<user>/<kebab-slug>-<id>`, base `origin/main`. PR title
  `type(scope): subject #<id>`; draft first.
- Stages and publish steps: `tasks.md`.
- Every task folder records its workspace (repo, base branch, branches with
  worktrees, PR URLs). Put repo and branch in the contract.
