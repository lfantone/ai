---
name: swarm
description: Interactive workflow the user starts with /swarm; never activate it yourself. Runs one ticket through investigate, plan, implement, verify and inspect, each role a Claude Code or OpenCode session in its own herdr tab, looping verify and review findings back to the developer.
compatibility: Requires herdr (run inside a herdr pane), Claude Code or OpenCode 2 with this catalog's commands installed, git, jq, and Node 22.18+ (runs TypeScript natively).
---

# Swarm

`scripts/swarm.ts` (next to this file) conducts the pipeline; you only start it. Arguments:
`<slug> [ticket] [--kind claude|opencode] [--from investigate|plan|implement|verify|inspect] [--rounds <n>] [--verify <target>] [--model <role>=<model>]... [--effort <role>=<level>]...`.
The ticket defaults to the slug (a Jira key); `--kind` defaults to `claude` (pass `opencode`
when the user runs OpenCode), `--verify` to `local`, `--rounds` to 3.

Role models default to po opus · high, lead opus · high, dev sonnet · medium, verifier
sonnet · medium, reviewer opus · medium. `--model` takes a tier (`haiku`, `sonnet`, `opus`) or a
full model id; `--effort` one of `low`, `medium`, `high`, `xhigh`, `max`.

## Start

1. Check `test "${HERDR_ENV:-}" = 1`. Outside herdr, say so and stop.
2. From the repository's checkout, run the conductor in a new pane below this one, keeping the
   user's focus here:

   ```bash
   P=$(herdr pane split --current --direction down --cwd "$PWD" --no-focus \
     ${CLAUDE_CONFIG_DIR:+--env "CLAUDE_CONFIG_DIR=$CLAUDE_CONFIG_DIR"} | jq -r .result.pane.pane_id)
   herdr pane run "$P" "node <skill dir>/scripts/swarm.ts <arguments>"
   ```

3. Tell the user: a `<repository> | <slug>` workspace holds one tab per role (`po`, `lead`, `dev`,
   `verifier`, `reviewer`); the conductor's pane logs each step; a herdr notification means a
   role is waiting for them in its tab. Then stop: never drive the roles yourself.

## How it runs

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
- It stops at the first `BLOCKED` or `STOPPED`, or after the last round, and prints the
  `--from` command that resumes. Rerunning reuses the live sessions.
- It never runs `/publish`: when review is clean it tells the user to run `/publish <slug>` in
  the dev tab.

## Gotchas

- New herdr panes and tabs don't inherit the starter's environment. The start step passes
  `CLAUDE_CONFIG_DIR` to the conductor's pane, and the conductor to every tab, so the roles run on
  the Claude Code account that started the swarm; its first log line names that account.
- A command's own `model:` or `effort:` pin wins over its role's while it runs (`/investigate`,
  `/plan`, `/implement` pin theirs). Reused sessions keep the model they started with.
- OpenCode's TUI has no model flag: each role's tab gets `OPENCODE_CONFIG_CONTENT` with its
  model (tiers map to the GitHub Copilot ids, effort becomes the variant), and OpenCode runs
  `--standalone`, because the shared background service ignores a tab's environment.
- The first session in a folder the agent doesn't trust yet stops at its trust prompt; the
  conductor notifies and waits for the user's answer.
- OpenCode asks before writing outside the project: allow `~/.agents/work/**`
  (`docs/opencode.md`, State folder) or each verdict write waits on an approval.
