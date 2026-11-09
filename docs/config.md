# Dashboard configuration

`src/core/config.mjs` loads environment settings, `config/handoff.json`,
and `config/profiles.json`. It applies defaults and checks
values before the dashboard uses them.

Run `bin/qa-dashboard --print-config` to print the effective configuration.
The command masks keys, secrets, tokens, passwords, and email values.

## Dashboard environment settings

| Setting | Default | Purpose |
|---|---|---|
| `QA_DASHBOARD_ROOT` | Detected main checkout | Select the main repository for scripts and state. |
| `QA_DASHBOARD_STATE_DIR` | `~/.local/state/qa-dashboard` | Store dashboard state and event cursors. |
| `QA_DASHBOARD_API_PORT` | `4318` | Local API server port. Valid range: 1–65535. |
| `QA_DASHBOARD_WEB_PORT` | `4317` | Dashboard web port. Valid range: 1–65535. |
| `QA_DASHBOARD_MASTER_PROFILE` | `config/profiles.json` default: `opencode` | Select the master profile. |
| `QA_DASHBOARD_MASTER_AGENT_NAME` | Selected profile's master agent | Override the protected master agent name. |
| `QA_DASHBOARD_ORCHESTRATOR_TARGET` | Selected profile's master agent | Choose the default target for orchestrator prompts. |
| `QA_DASHBOARD_MAX_PARALLEL_CHORES` | `3` | Limit active chores. Valid range: 1–3. |
| `QA_DASHBOARD_HELPER_WAKE_INTERVAL_MS` | `60000` | Set the helper-wake interval. Valid range: 1–3600000 ms. |
| `QA_DASHBOARD_WAKE_MODE` | `router` | Use `router` or `poll` mode. |
| `QA_DASHBOARD_WAKE_CPU_GUARD` | `on` | Set the helper-wake CPU guard to `on` or `off`. |
| `QA_DASHBOARD_WAKE_NOTIFY` | `0` | Enable the optional macOS notification with `1`. |
| `QA_DASHBOARD_WAKE_EXCLUDE` | Empty | Comma-separated agent names excluded from wakes. |
| `QA_DASHBOARD_WAKE_EVENT_ID` | Empty | Restrict one wake run to a specific event. |
| `QA_DASHBOARD_DISABLE_NOTIFICATIONS` | `0` | Disable chore notifications with `1`. |
| `QA_DASHBOARD_TEST_API_ONLY` | `0` | Start only the API. Used by tests. |
| `QA_DASHBOARD_BOOT_ENSURE` | `1` | Start or check the watcher during master boot. |
| `QA_DASHBOARD_READ_TIMEOUT_MS` | `5000` | Set the dashboard read-command timeout. Valid range: 1–120000 ms. |
| `QA_DASHBOARD_SNAPSHOT_DIR` | Not set | Override the snapshot output directory. |
| `QA_DASHBOARD_TERMINAL_BIN` | `KITTY_BIN`, if set | Select the terminal executable. |
| `QA_DASHBOARD_WORKTREE_ROOT` | Sibling `<repo>-worktrees` directory | Select where chore worktrees are created. |
| `QA_DASHBOARD_PROTECTED_PANE_ID` | Not set | A Herdr pane id that the master and watcher never prompt or close. |
| `QA_DASHBOARD_APPEND_SCRIPT` | `<repo>/scripts/append-progress-event.mjs` | Select the progress-event append script. |
| `QA_DASHBOARD_CLAUDE_TEAM_DIR` | `~/.claude-team` | Select the isolated Claude Team configuration directory. |
| `QA_DASHBOARD_CLAUDE_ENTERPRISE_DIR` | `~/.claude` | Select the Claude Enterprise configuration directory. |
| `QA_DASHBOARD_OPENCODE_DB` | `~/.local/share/opencode/opencode.db` | Select the OpenCode usage database. |
| `QA_DASHBOARD_AGENT` | Not set | Default agent name for local progress scripts. |
| `QA_DASHBOARD_AGENT_NAME` | Not set | Agent name supplied to task scripts. |

The ports, chore limit, helper-wake interval, profile, and mode are validated.
Invalid values stop configuration loading with a clear error.

## Other supported environment settings

| Setting | Default | Purpose |
|---|---|---|
| `HERDR_BIN_PATH` | `herdr` | Herdr command path. |
| `HERDR_ENV` | Not set | Marks a Herdr-managed pane. |
| `HERDR_PANE_ID` | Not set | Identifies the current Herdr pane. |
| `HERDR_AGENT_NAME` | Not set | Identifies the current Herdr agent. |
| `GH_BIN` | `gh` | GitHub CLI path. |
| `GIT_BIN` | `git` | Git executable path. |
| `NPM_BIN` | `npm` | Package manager executable path. |
| `TAR_BIN` | `tar` | Tar executable path. |
| `WORKDAY_INVENTORY_SCRIPT` | `~/.claude/skills/workday-manager/scripts/fetch_workday.py` | Optional script that prints open PRs as JSON for the PR card. |
| `PROGRESS_EVENT_LOG` | `<repo>/chores/events.jsonl` | Override the progress-event log path. |
| `PUBLISH_AGENT` | Not set | Publisher name used outside Herdr. |
| `KITTY_BIN` | Not set | Fallback terminal executable. |
| `AWS_PROFILE` | Not set | Checked before a Claude Team launch; production profiles are refused. |
| `ANTHROPIC_API_KEY` | Not set | Claude API key; never passed to Claude Team seats. |

## JSON settings

- `config/handoff.json` selects the OpenCode profile, model, default agent name,
  and display label.
- `config/profiles.json` defines each master profile, launch command,
  environment templates, capabilities, and cost tier.

Configuration validation checks the profile definitions and the handoff model.
It does not print secret values.
