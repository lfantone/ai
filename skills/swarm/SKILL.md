---
name: swarm
description: Interactive workflow the user starts with /swarm; never activate it yourself. Runs one ticket through investigate, plan, implement, inspect and verify, each role a Claude Code or OpenCode session in its own herdr tab, looping review and verify findings back to the developer.
compatibility: Requires herdr (run inside a herdr pane), Claude Code or OpenCode 2 with this catalog's commands installed, git, jq, and Node 22.18+ (runs TypeScript natively).
---

# Swarm

`scripts/swarm.ts` (next to this file) conducts the pipeline; you only start it. Arguments:
`<slug> [ticket] [--kind claude|opencode] [--from investigate|plan|implement|inspect|verify] [--rounds <n>] [--verify <target>] [--model <role>=<model>]... [--effort <role>=<level>]... [--parallel <n>] [--publish] [--agent <role>=<agent>]...`.
The ticket defaults to the slug (a Jira key); `--kind` defaults to `claude` (pass `opencode`
when the user runs OpenCode), `--verify` to the plan's target, `--rounds` to 3.
Pass `--publish` only when the user asks the swarm to publish: it is their yes for the run's
commits, pushes, and PRs, and the conductor then sends `/publish` to the dev tab itself.

Role models default to po opus · high, lead opus · high, dev sonnet · medium, verifier
sonnet · medium, reviewer opus · medium. `--model` takes a tier (`haiku`, `sonnet`, `opus`) or a
full model id; `--effort` one of `low`, `medium`, `high`, `xhigh`, `max`.

## Start

1. Check `test "${HERDR_ENV:-}" = 1`. Outside herdr, say so and stop.
2. With Claude Code, if the repository has `.claude/agents/`, read each agent's description and
   `tools:` line and suggest which fit a role (`--agent dev=senior-developer`): po investigates,
   lead plans, dev implements, verifier runs scenarios (must be able to start `Ditto`), reviewer
   reviews (must be able to start `Mewtwo`). The user confirms the mapping; leave the rest out.
3. From the repository's checkout, run the conductor in a new pane below this one, keeping the
   user's focus here:

   ```bash
   P=$(herdr pane split --current --direction down --cwd "$PWD" --no-focus \
     ${CLAUDE_CONFIG_DIR:+--env "CLAUDE_CONFIG_DIR=$CLAUDE_CONFIG_DIR"} \
     ${XDG_CONFIG_HOME:+--env "XDG_CONFIG_HOME=$XDG_CONFIG_HOME"} | jq -r .result.pane.pane_id)
   herdr pane run "$P" "node <skill dir>/scripts/swarm.ts <arguments>"
   ```

4. Tell the user: a `<repository> | <slug>` workspace opens a tab per role (`po`, `lead`, `dev`,
   `verifier`, `reviewer`) as each starts working; when the lead splits the work, each sub-issue
   gets its own worktree and tabs. The conductor's pane logs each step, and a herdr notification
   means a role is waiting for them in its tab. Then stop: never drive the roles yourself.

## When the user asks

Read `references/runs.md` when the user asks how a run behaves (verdicts, loops, splits into
sub-issues, resuming), or when a run stopped, misbehaved, or ran on the wrong account or model.
