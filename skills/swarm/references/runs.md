# How a swarm run behaves

## Pipeline

- Pipeline: `/investigate` (po) → `/plan` (lead) → `/implement` (dev) → `/verify` (verifier,
  FAIL → `/implement` → again) → `/inspect` (reviewer, request-changes → `/implement` → again).
- Before each command a role gets a one-line brief: its role, the slug, and, when the command
  is completely done, one line in `<work dir>/swarm/<role>.done`: a verdict word (`DONE`,
  `PASS`/`FAIL`/`BLOCKED`, `CLEAN`/`CHANGES`, or `STOPPED`), then a short reason. The conductor
  decides on the word only; the reason goes to its log and its final notification.
- A role that settles without that file is waiting for the user: the commands' HARD STOPs
  (ticket and plan approval, the verify environment) and permission prompts land there.
- Every role but the verifier starts a new session before each command (`/clear` in Claude
  Code, `/new` in OpenCode); the verifier keeps its session so round 1's environment and
  scenarios carry over.
- **Split:** a lead whose plan splits the work into sub-issues (each with its own work dir and
  `ticket.md`) answers `SPLIT` and lists them in `swarm/subtasks.json` with their dependencies.
  The lead then plans every sub-issue up front (approved plans are skipped). Each sub-issue runs
  in a lane: a git worktree at `<repo>.swarm/<slug>` on branch `swarm/<slug>`, with its own
  `dev`, `verifier`, and `reviewer` tabs (`dev <slug>`), until verify and review both pass.
  Independent lanes run side by side, `--parallel` at once (3). A lane that needs another starts
  once the user has run `/publish` for that one, on its branch; a failed lane skips its dependents.
- It stops at the first `BLOCKED` or `STOPPED`, or after the last round, and prints the
  `--from` command that resumes.
- It never runs `/publish`: when review is clean it tells the user to run `/publish <slug>` in
  the dev tab (in a lane, the lane's dev tab).

## Resuming

Rerun the same command with `--from <phase>`; the conductor keeps no state of its own.

- Live sessions are reused with the model and account they started with. A role still on the
  command it is about to get (sent in `swarm/<role>.sent`, no verdict yet) is waited for, not
  cleared and sent it again, so restarting the conductor never loses work in progress.
- A split run with `--from implement` or later goes straight to the lanes: approved sub-issue
  plans and published sub-issues are skipped. Each other lane resumes from its verdict files: at
  the first phase that has not passed since the one before it, at `implement` when verify or
  review findings are newer than the last fix, or straight to "run `/publish`" when verify and
  review both passed after the last fix.

## Gotchas

- New herdr panes and tabs don't inherit the starter's environment. The start step passes
  `CLAUDE_CONFIG_DIR` to the conductor's pane, and the conductor to every tab, so the roles run on
  the Claude Code account that started the swarm; its first log line names that account.
- Roles start in their tab on their first command, so a split run has no idle dev tabs.
- A command's own `model:` or `effort:` pin wins over its role's while it runs (`/investigate`,
  `/plan`, `/implement` pin theirs). Reused sessions keep the model they started with.
- OpenCode's TUI has no model flag: each role's tab gets `OPENCODE_CONFIG_CONTENT` with its
  model (tiers map to the GitHub Copilot ids, effort becomes the variant), and OpenCode runs
  `--standalone`, because the shared background service ignores a tab's environment.
- The first session in a folder the agent doesn't trust yet stops at its trust prompt; the
  conductor notifies and waits for the user's answer.
- OpenCode asks before writing outside the project: allow `~/.agents/work/**`
  (`docs/opencode.md`, State folder) or each verdict write waits on an approval.
