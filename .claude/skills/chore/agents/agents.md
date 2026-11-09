# Chore role roster

```yaml
task master:
  briefing_path: .claude/skills/chore/agents/masters.md
  profile_source: selected dashboard master profile; default opencode
  model_source: config/handoff.json for OpenCode; profile launch command for Claude
  input_contract: profile-safe counts and statuses; never expose Team-restricted content
  output_contract: queued work assignments, received acknowledgements, review, and completion status
  failure_signal: Herdr or model blocker; report and stop without fallback

worker:
  briefing_path: .claude/skills/chore/agents/worker.md
  profile_source: fixed opencode agent started through Herdr
  model_source: exact model from approved OpenCode handoff
  input_contract: only events assigned to this agent and work ID
  output_contract: received acknowledgement, progress/completion posts, and pane report
  failure_signal: exact blocker in event log and pane, then stop

master_profiles:
  default: opencode
  opencode:
    cost_tier: low
    access: [gh, mcp]
    routing: Default for chores, intake and tracker work.
  claude-team:
    cost_tier: high
    access: [gh]
    mcp: false
    routing: Heavy repo coding.
    task_contract:
      allowed: true
      source: work-manager-written tasks/<id>/contract.md after the user approves the named plan
      allowed_fields: [task_id, task_url_for_PR, repo, branch, paraphrased_scope, acceptance_checks, test_commands, approved_PR_metadata]
      forbidden: [raw_ticket_text, comments, personal_data, secrets]
    event_limit: statuses only; no task text in assignment or progress events
    safety: refuse production AWS_PROFILE or Kubernetes context; do not pass ANTHROPIC_API_KEY.
  claude-enterprise:
    cost_tier: expensive
    access: [gh, slack, mcp]
    routing: Work that needs chat or MCP access.
  profile_recording: Record the explicit profile for every started agent. Verify, never infer: a Claude seat is confirmed by confirm-seat-profile.mjs, not from CLAUDE_CONFIG_DIR alone.
  unknown_claude_profile: Show Claude (profile unknown).
  team_config_rule: Never copy MCP servers, settings, or credentials from ~/.claude to ~/.claude-team.
  team_extension_rule: Do not add MCPs, plugins, or hooks that call external services.

master_roles:
  work_master:
    briefing_path: .claude/skills/chore/agents/work-manager.md
    typical_profile: opencode
    layer: work
    owns: tracker writes, intake and refinement, managed-work items, publish
    never: repo work, merging
  task_master:
    briefing_path: .claude/skills/chore/agents/task-master.md
    typical_profile: claude-team (Haiku), separate chat
    layer: task
    owns: chores, asks, task execution, child merges, final PR prep
    never: tracker writes
  rule: Each master reads only its layer slice and proposes only for its own layer.
helper_duties: [own branch freshness, commit by intent, report scope_drift, may log friction and propose]
```

## Agent naming

Names are identities in the event log. They are set once when an agent starts,
and no code renames a running agent.

| Name | Pool | Variant | Role (`config/agent-roles.json`) |
| --- | --- | --- | --- |
| `work-manager` | master | opencode | work manager |
| `task-master` | master | none | task master |
| `opencode-master` | master, legacy | opencode | work manager (until restart) |
| `claude-master` | master | none | work manager |
| `fable` | master, legacy | none | task master (until restart) |
| `chore-N` | chore | opencode | reviewer or implementer, by entry |
| `chore-team-N` | chore | team (Claude Team) | implementer (pattern) |
| `ask-N` | ask | none | ask (pattern) |
| `task-N` | task | none | task (pattern) |

- `N` is a positive integer. Other names stay valid as legacy and sort last.
- Roles are editable in `config/agent-roles.json` without code changes.
  Exact names win over patterns; a name with neither gets no role.

Seats: `chore-N`, `ask-N` and `task-N` are seats from `config/seats.json`. The
seat is the identity in the event log, and the model is metadata of whoever
occupies it. An agent named with its seat id works unchanged. A new occupant
of a seat resumes the open chore its predecessor left. `chore-team-N` and
`chore-reviewer` are legacy names: they keep working until they vacate and are
never renamed.
