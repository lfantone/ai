# How a swarm run behaves

## Pipeline

- Pipeline: `/investigate` (po) → `/plan` (lead) → `/implement` (dev) → `/verify` (verifier,
  FAIL → `/implement` → again) → `/inspect` (reviewer, request-changes or approve-with-nits →
  `/implement` → again). Nits still open after the last round don't block the change.
- Before each command a role gets a one-line brief: its role, the slug, and, when the command
  is completely done, one line in `<work dir>/swarm/<role>.done`: a verdict word (`DONE`,
  `PASS`/`FAIL`/`BLOCKED`, `CLEAN`/`NITS`/`CHANGES`, or `STOPPED`), then a short reason. The conductor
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
  once that one is published (`/publish`), on its branch; a failed lane skips its dependents.
- It stops at the first `BLOCKED` or `STOPPED`, or after the last round, and prints the
  `--from` command that resumes.
- Without `--publish` it never runs `/publish`: when review is clean it tells the user to run
  `/publish <slug>` in the dev tab (in a lane, the lane's dev tab). With `--publish`, the user's
  yes for the run, it sends `/publish <slug>` to that dev tab, which still asks the user once
  about the commit message.

## Resuming

Rerun the same command with `--from <phase>`. Besides the verdicts, the conductor records the
last command each role took up in `swarm/<role>.sent`.

- Live sessions are reused with the model and account they started with.
- At the rerun's first command only, a role it finds running, busy (working or asking for
  approval), with that same command in `.sent` and no verdict yet, is waited for instead of
  cleared and sent it again, so a restart never loses work in progress. A role idle at a question
  gets the command again. To force a resend, delete the role's `.sent` or stop the agent.
- A split run with `--from implement` or later goes straight to the lanes: approved sub-issue
  plans and published sub-issues are skipped. Each other lane resumes in the pipeline's order from
  its verdict files: at implement for new work (a plan approved after the last fix) or findings or
  nits newer than the last fix, at verify after a fix that verify has not seen or against another
  `--verify` target, at inspect after a fix for review findings, or straight to "run `/publish`".
  A lane whose worktree is gone, or any lane of a run started at plan or earlier, starts at
  implement.
- A stopped lane resumes with its parent run: `swarm <parent> --from implement`.

## Gotchas

- New herdr panes and tabs don't inherit the starter's environment. The start step passes
  `CLAUDE_CONFIG_DIR` to the conductor's pane, and the conductor to every tab, so the roles run on
  the Claude Code account that started the swarm; its first log line names that account.
- Roles start in their tab on their first command, so a split run has no idle dev tabs.
- A command's own `model:` or `effort:` pin wins over its role's while it runs (`/investigate`,
  `/plan`, `/implement` pin theirs). Reused sessions keep the model they started with.
- A role mapped with `--agent` starts as that agent (`claude --agent`), with `--model` still
  setting its model; the conductor refuses an agent whose `tools:` line lacks what the role's
  command needs. Every other role starts with the repository's default `agent` setting turned
  off, so a project agent such as a product owner doesn't become every role.
- A repository's own command or skill named like a workflow command (paxis-zero's `/verify` and
  `/implement`) runs instead of the catalog's. The conductor finds these at startup, logs them,
  and tells the role to follow the catalog's command file instead, with read access to its
  folder; that file's `model:` and `effort:` pins then don't apply.
- OpenCode's TUI has no model flag: each role's tab gets `OPENCODE_CONFIG_CONTENT` with its
  model (tiers map to the GitHub Copilot ids, effort becomes the variant), and OpenCode runs
  `--standalone`, because the shared background service ignores a tab's environment.
- The first session in a folder the agent doesn't trust yet stops at its trust prompt; the
  conductor notifies and waits for the user's answer.
- OpenCode asks before writing outside the project: allow `~/.agents/work/**`
  (`docs/opencode.md`, State folder) or each verdict write waits on an approval.
