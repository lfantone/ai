---
name: swarm
description: Interactive workflow the user starts with /swarm; never activate it yourself. Runs one ticket through investigate, plan, implement, verify and inspect, each role a Claude Code or OpenCode session in its own herdr tab, looping verify and review findings back to the developer.
compatibility: Requires herdr (run inside a herdr pane), Claude Code or OpenCode 2 with this catalog's commands installed, git, jq, and Node 22.18+ (runs TypeScript natively).
---

# Swarm

`scripts/swarm.ts` (next to this file) conducts the pipeline; you only start it. Arguments:
`<slug> [ticket] [--kind claude|opencode] [--from investigate|plan|implement|verify|inspect] [--rounds <n>] [--verify <target>]`.
The ticket defaults to the slug (a Jira key); `--kind` defaults to `claude` (pass `opencode`
when the user runs OpenCode), `--verify` to `local`, `--rounds` to 3.

## Start

1. Check `test "${HERDR_ENV:-}" = 1`. Outside herdr, say so and stop.
2. From the repository's checkout, run the conductor in a new pane below this one, keeping the
   user's focus here:

   ```bash
   P=$(herdr pane split --current --direction down --cwd "$PWD" --no-focus | jq -r .result.pane.pane_id)
   herdr pane run "$P" "node <skill dir>/scripts/swarm.ts <arguments>"
   ```

3. Tell the user: a `swarm <slug>` workspace holds one tab per role (`po`, `lead`, `dev`,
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

- New herdr tabs don't inherit the starter's environment. The conductor passes
  `CLAUDE_CONFIG_DIR` to every tab it opens, so the roles run on the Claude Code account that
  started the swarm.
- The first session in a folder the agent doesn't trust yet stops at its trust prompt; the
  conductor notifies and waits for the user's answer.
- OpenCode asks before writing outside the project: allow `~/.agents/work/**`
  (`docs/opencode.md`, State folder) or each verdict write waits on an approval.
