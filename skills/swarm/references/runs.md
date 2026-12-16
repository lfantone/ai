# How a swarm run behaves

## Pipeline

- Pipeline: `/investigate` (po) → `/plan` (lead) → `/implement` (dev) → `/inspect` (reviewer,
  request-changes or approve-with-nits → `/implement` → again) → `/verify` (verifier, FAIL →
  `/implement` → again). Verify is the slow check, so it runs once, after the review rounds; a
  review that never settles ends the run without it. Nits still open after the last round don't
  block the change; the conductor settles the reviewer's verdict to `CLEAN` so a rerun doesn't
  reopen them.
- A fix for a verify failure is verified, then reviewed. Nits found there first are accepted; a
  must-fix is fixed, reviewed, and verified again (so `/publish` always finds a current
  `verify.md`). Each time one check's fixes undo the other's pass is a cycle; after `--rounds`
  of them the run ends exhausted.
- Before each command a role gets a one-line brief: its role, the slug, and, when the command
  is completely done, one line in `<work dir>/swarm/<role>.done`: a verdict word (`DONE`,
  `PASS`/`FAIL`/`BLOCKED`, `CLEAN`/`NITS`/`CHANGES`, or `STOPPED`), then a short reason. The
  conductor decides on the word only; the reason goes to its log and its final notification.
- A role that settles without that file is waiting for the user: the commands' HARD STOPs
  (ticket approval; plan approval, which also settles the verify environment; a sign-in, or an
  environment fact still missing at verify) and permission prompts land there.
- Every role but the verifier starts a new session before each command (`/clear` in Claude
  Code, `/new` in OpenCode); the verifier keeps its session so round 1's environment and
  scenarios carry over.
- **Split:** a lead whose plan splits the work into sub-issues (each with its own work dir and
  `ticket.md`) answers `SPLIT` and lists them in `swarm/subtasks.json` with their dependencies.
  The lead then plans every sub-issue up front (approved plans are skipped). Each sub-issue
  runs in a lane: a git worktree at `<repo>.swarm/<slug>` on branch `swarm/<slug>`, with its
  own `dev`, `verifier`, and `reviewer` tabs (`dev <slug>`), until review and verify both pass.
  Independent lanes run side by side, `--parallel` at once (3), but verify one at a time: they
  share one browser, whose cookies ignore ports. A verifier waiting for the user holds up the
  others. A lane that needs another starts once that one is published (`/publish`), on its
  branch; a failed lane skips its dependents.
- It stops at the first `BLOCKED` or `STOPPED`, or after the last round, and prints the
  `--from` command that resumes.
- Without `--publish` it never runs `/publish`: when review is clean it tells the user to run
  `/publish <slug>` in the dev tab (in a lane, the lane's dev tab). With `--publish`, the user's
  yes for the run, it sends `/publish <slug>` to that dev tab, which still asks the user once
  about the commit message. Its verdict goes to `swarm/publish.done`, not the dev's own file, and
  `DONE` there means pushed with the PR open. A lane whose `/publish` stops still counts as
  finished: its dependents wait for the user's own `/publish`.
- A lane counts as published when git shows its branch pushed with nothing left to commit or push
  (untracked files included), or when the conductor published it (in that run or an earlier one,
  after the last fix) and its branch still exists, was pushed, and has nothing left to commit,
  even once its remote branch is deleted after merging. A pushed lane held back only by
  uncommitted changes (a new file nobody added, a rewritten lockfile) gets one notification
  listing them.

## Resuming

Rerun the same command with `--from <phase>`. Besides the verdicts, the conductor records the
last command each role took up in `swarm/<role>.sent`, and the git tree each verdict was given on
in `swarm/<role>.tree`, only when the code didn't change while the role worked.

- Live sessions are reused with the model and account they started with.
- A run started at verify or inspect skips only the checks its verdict files show passed since
  the last fix (`dev.done`) on the code as it is now: `--from inspect` after review fixes still
  verifies them, and edits made by hand since a check ran make it run again. Lanes resume the
  same way.
- At the rerun's first command only, a role it finds running, busy (working or asking for
  approval), with that same command in `.sent` and no verdict yet, is waited for instead of
  cleared and sent it again, so a restart never loses work in progress. A role idle at a question
  gets the command again. To force a resend, delete the role's `.sent` or stop the agent.
- A split run with `--from implement` or later goes straight to the lanes: approved sub-issue
  plans and published sub-issues are skipped. Each other lane resumes from its verdict files
  and the last fix (`dev.done`): at implement for new work (a plan approved after the fix) or
  findings or nits newer than it; at verify after a fix for a verify failure; at inspect, then
  verify, for whichever hasn't passed since the fix (with `--verify`, a pass against another
  target doesn't count); or straight to publish when both have. A lane whose worktree is gone,
  or any lane of a run started at plan or earlier, starts at implement.
- A stopped lane resumes with its parent run: `swarm <parent> --from implement`.

## Gotchas

- New herdr panes and tabs don't inherit the starter's environment. The start step passes
  `CLAUDE_CONFIG_DIR` and `XDG_CONFIG_HOME` to the conductor's pane, and the conductor to every
  tab, so the roles run on the Claude Code account and OpenCode config that started the swarm; its
  first log line names them.
- Roles start in their tab on their first command, so a split run has no idle dev tabs.
- The verifier starts with `--chrome` (Claude in Chrome) in Claude Code, so `/verify` can sign in
  and drive web scenarios in the browser.
- A command's own `model:` or `effort:` pin wins over its role's while it runs (`/investigate`,
  `/plan`, `/implement` pin theirs). Reused sessions keep the model they started with.
- A role mapped with `--agent` starts as that agent (`claude --agent`), with `--model` still
  setting its model. The conductor finds it by its `name:` line in the repository's and the
  user's agents folders, and warns (log and notification) when its `tools:` (any YAML form; an
  empty one inherits every tool) lacks, or its `disallowedTools:` removes, what the role's
  command needs: `Read`, `Write`, `Edit`, `Bash`, `Skill`, and the subagent it starts. It also
  warns about an agent it can't find, such as a plugin's `plugin:agent`, and a verifier with a
  tools list (sign-in needs the browser tools). Warnings never stop the run: an agent that
  really lacks a tool stops in its tab, where the conductor calls the user. A lane's worktree
  holds only what is committed, so a mapped agent whose file isn't committed gets a warning
  when its lane starts. When a settings file sets a default `agent`, every other role starts
  with it turned off, so a project agent such as a product owner doesn't become every role.
- A repository's own command or skill named like a workflow command (paxis-zero's `/verify` and
  `/implement`) runs instead of the catalog's; a copy identical to the catalog's (a project
  install) doesn't count. The conductor finds these at startup, logs them,
  and tells the role to follow the catalog's command file instead. Claude Code roles get a read rule
  for its folder (not `--add-dir`, which asks to trust the folder in every new session), OpenCode
  roles an `external_directory` allow; that file's `model:` and `effort:` pins then don't apply.
- OpenCode's TUI has no model flag: each role's tab gets `OPENCODE_CONFIG_CONTENT` with its
  model (tiers map to the GitHub Copilot ids, effort becomes the variant), and OpenCode runs
  `--standalone`, because the shared background service ignores a tab's environment.
- The first session in a folder the agent doesn't trust yet stops at its trust prompt; the
  conductor notifies and waits for the user's answer.
- OpenCode asks before writing outside the project: allow `~/.agents/work/**`
  (`docs/opencode.md`, State folder) or each verdict write waits on an approval.
