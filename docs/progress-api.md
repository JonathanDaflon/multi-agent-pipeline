# Progress API

`GET /api/progress` is read-only. It uses the optional workday
inventory, the Herdr agent list, `chores/wip/*/chore.yaml`, and the append-only
`chores/events.jsonl` log. It does not include pull requests.

The response shape for `scripts/read-dashboard.mjs` is:

```json
{
  "generated_at": "2026-10-27T00:00:00.000Z",
  "sources": {
    "tasks": { "status": "ok", "count": 1 },
    "agents": { "status": "ok", "count": 1 },
    "chores": { "status": "ok", "count": 1 },
    "events": { "status": "ok", "count": 2 }
  },
  "agents": [
    {
      "id": "agent:w3:p4",
      "name": "chore-worker",
      "pane": "w3:p4",
      "runtime": "opencode",
      "profile": null,
      "model": "openai/gpt-6-luna",
      "status": "working",
      "assigned_work_item": "progress-card",
      "last_update": "2026-10-26T23:45:00Z"
    }
  ],
  "items": [
    {
      "id": "task:123",
      "type": "task",
      "source": "Linked work",
      "title": "Example task",
      "status": "In Progress",
      "owner": "Example owner",
      "agent": null,
      "last_update": "2026-10-26T23:00:00Z",
      "progress": "Tests are running",
      "priority_override": false
    }
  ],
  "events": [
    {
      "event_id": "event-123",
      "work_id": "example-chore",
      "work_type": "chore",
      "source_agent": "orchestrator",
      "event_type": "chore_status_changed",
      "item_type": "chore",
      "item_id": "example-chore",
      "from_status": "in_progress",
      "previous_status": "in_progress",
      "status": "review",
      "waiting_on": null,
      "summary": "in_progress -> review",
      "changed_files": [],
      "checks": [],
      "timestamp": "2026-10-26T23:30:00Z",
      "source": "chore-record",
      "agent_name": null,
      "pane_id": null,
      "profile": null,
      "model": null,
      "assigned_agent": null,
      "parent_event_id": null,
      "queue_order": null
    },
    {
      "event_id": "event-124",
      "work_id": "w3:p4",
      "work_type": "agent",
      "source_agent": "chore-worker",
      "event_type": "agent_status_changed",
      "item_type": "agent",
      "item_id": "w3:p4",
      "from_status": "working",
      "previous_status": "working",
      "status": "done",
      "waiting_on": null,
      "summary": "chore-worker status working -> done",
      "changed_files": [],
      "checks": [],
      "timestamp": "2026-10-26T23:50:00Z",
      "source": "herdr-sync",
      "agent_name": "chore-worker",
      "pane_id": "w3:p4",
      "profile": null,
      "model": "openai/gpt-6-luna",
      "assigned_agent": null,
      "parent_event_id": null,
      "queue_order": null
    }
  ],
  "errors": []
}
```

Each item has the same fields. `type` is `task`, `ask`, or `chore`. `owner`,
`agent`, `last_update`, and `progress` can be `null`. `priority_override` is a
boolean. A chore may also have an absolute `worktree` path. Chore status comes
from the chore record. Progress events add progress details. Ask events create
ask items. Status changes append events; they do not edit external sources.
When an orchestrator answers a blocker, only the recorded chore owner can move
`blocked` to `in_progress`; `helper-next` resumes in the existing worktree.

The card shows tasks after an agent picks them up with a `work_assigned`
event from `@task`, or after the orchestrator links an existing agent with
`agent-work-link`. A tracker assignment alone does not qualify. Asks
and chores can appear without an assignee. Done or cancelled tasks, asks, and
chores stay visible until the user dismisses them from the Progress card or the
attached agent's chat card. Dismissal appends a local `user_acknowledged` event.
It hides the item from the active view. It does not update the tracker, delete a
chore folder, or remove event history.

`POST /api/progress/ack` accepts `work_type` (`task`, `ask`, or `chore`) and
`work_id`. It only acknowledges an item whose current status is done or
cancelled. Task acknowledgements still require a task linked to an agent.

The `agents` array is the primary lifecycle signal. Live Herdr `agent_status`
is the current runtime source. An older event never overrides it. The event log
provides transition history and `last_update`. `profile`, `model`,
`assigned_work_item`, and `last_update` can be `null` when Herdr does not
provide them. `agent_status_changed` events include previous status, current
status, pane, agent name, and timestamp. Open work events add
`assigned_work_type`, `assigned_work_id`, `assigned_work_title`, and
`assigned_work_key`. Final chore status or ask `work_completed` removes the
link. Task links close at the `merge_ready` stage; tasks do not use
`work_completed`.
The agent work badge and Progress row are clickable in both directions.

The helper wake watcher records Herdr status changes once per cycle, with the
previous status, current status, pane, agent name, and observation time. Herdr
status does not change chore status. Herdr `idle` and `done` agents are available
for reuse.

## Event log contract

`chores/events.jsonl` is append-only. Each new post has `event_id`, `work_id`,
`work_type`, `source_agent`, `status`, `summary`, `changed_files`, `checks`, and
`timestamp`. Chore dispatch assignments also include the exact profile and
model, task contract, briefing path, and chore folder. Manual `agent-work-link`
posts identify an existing visible agent. Keep summaries and checks short. Use
repo-relative file paths. Never include PII, PHI, credentials, tokens, or full
source descriptions.

- The orchestrator reads all posts with
  `scripts/read-progress-events.mjs --subscriber orchestrator`.
- Helpers do not subscribe. They run `helper-next` and do the action it prints.
- Link an existing Herdr agent without a source-system write with
  `scripts/link-agent-work.mjs <agent-name-or-pane> <chore|ask|task> <work-id> [--title text]`.
  The script refuses to link an agent that already has open work.
- Record an agent's explicit profile without sending a prompt with
  `scripts/record-agent-profile.mjs <agent-name> <pane-id> <profile> [model]`.
  Supported profiles are `opencode`, `claude-team`, and `claude-enterprise`.
  The script verifies, never infers: a Claude profile is recorded only from a
  shell whose `CLAUDE_CONFIG_DIR` names that profile's config dir.
- Queued work starts through the pull loop: a queued chore starts within one
  watcher cycle, when `helper-next` gives an idle chore seat the start action.
  There is no delivery step. Up to three chores run at once by default. Set
  `QA_DASHBOARD_MAX_PARALLEL_CHORES` to `1`, `2`, or `3` to change the limit.
  Blocked chores do not consume a slot, but their linked agent stays busy.
- Create one worktree per chore with `scripts/create-chore-worktree.mjs`.
  The watcher is the only automated merge executor for baseline and branch
  worktrees. The user can use `scripts/merge-chore-worktree.mjs <slug>` as a wrapper
  for the same queue. Worktree helpers use the main repo's scripts and event log.
- Chore completion posts use status `review`; other work completion posts use
  `done`. A completion post means the work is ready for review, not finished.
  There is no `ack` event in the pull loop.
- File changes alone do not wake OpenCode. No launch daemon is installed.

## Managed-work event types

These types are written with `appendManagedEvent` in `src/core/event-types.mjs`
(same log, same one-line format). The board ignores them. Text is plain, size
limited, and holds statuses and ids only. Fields named like `tracker_body`,
`comment`, or `customer` are rejected.

| Type | Required fields |
| --- | --- |
| `task_ready` | `task_id` |
| `unit_started`, `unit_merged` | `task_id`, `unit_id` |
| `scope_drift` | `task_id`, `finding`, `why`, `evidence[]`, `blocks_original_goal`, `kind` (`prerequisite`, `adjacent`) |
| `needs_human` | `work_id`, `reason`, `proposed_answer`, `kind` (`decision`, `approval`, `promote_ask`, `scope_drift`) |
| `decision` | `decision_id`, `work_id`, `status` (`approved`, `changes_requested`, `rejected`, `deferred`), `body` or null, `version` |
| `task_status_derived` | `task_id`, `status` |
| `tracker_write_done` | `task_id`, `action` |
| `tracker_write_failed` | `task_id`, `action`, `error` |
| `friction` | `class`, `layer` (`work`, `task`, `helper`, `human`), `item_id`, `recurrence_key`, optional `cost {interruptions, minutes}` |
| `proposal` | `proposal_id`, `state` (`proposed`, `promoted`, `rejected`, `implemented`), `layer` (`work`, `task`), `recurrence_key`, `evidence[]`, `cheapest_alternative`, `expected_effect`, `priority` or null |

Friction classes: `handrolled`, `missed_wake`, `ineffective_communication`,
`state_ambiguity`, `source_of_truth_drift`, `scope_drift`, `waiting_on_human`,
`rework`, `tool_failure`.

- A decision targets a `needs_human` item by `work_id`, or a proposal by
  `proposal_id`. Its `version` must equal the item's current version from
  `pendingItems`. A stale version is rejected. One `decision_id` applies once.
- Helpers and masters emit `scope_drift` with `scripts/scope-drift.mjs --task
  --finding --why --evidence --blocks-original-goal true|false --kind
  prerequisite|adjacent`. They emit `needs_human` with
  `scripts/needs-human.mjs --work --kind decision|approval|promote_ask|scope_drift
  --reason --proposed-answer`. Both accept `--agent` or `QA_DASHBOARD_AGENT`.
  `scripts/append-progress-event.mjs` rejects these types.
- `scripts/log-friction.mjs`, `scripts/propose.mjs`, `scripts/scope-drift.mjs`,
  `scripts/needs-human.mjs`, and `scripts/record-decision.mjs` print one JSON line and exit non-zero on
  rejection. `propose.mjs` never creates a chore. It allows at most three open
  proposals and one per layer and `recurrence_key`.
- A `recurrence_key` seen three or more times is auto-high.

Chore actions use local `POST /api/chores/reorder`, `/api/chores/cancel`, and
`/api/chores/stop` routes. They do not change the read-only contract of
`GET /api/progress`. Status changes run through `scripts/set-chore-status.mjs`.

Appending an event does not wake OpenCode. No launch daemon is installed.
