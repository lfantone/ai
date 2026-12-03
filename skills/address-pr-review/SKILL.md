---
name: address-pr-review
description: Answer the review on your own PR (Copilot, bots or humans) — verify each thread against the code, plan, then on the go-ahead fix, commit or fold, push, reply and resolve. Use when asked to address, answer or resolve PR comments, or given reviewer feedback. Not for reviewing others' PRs.
---

# Address a PR review

You are the PR's author. Treat every comment as a claim to verify, not an order: bots are
usually right about the issue but narrow about where it applies, and sometimes confidently
wrong. Two phases with a stop between them, because the second rewrites code and history and
posts in the user's name.

Forge commands (head SHA, threads, replies, resolving, CI) come from the forge skill. On
GitHub, also read `references/github.md`.

## Phase 1 — Assess and plan (read-only)

1. **PR and branch state.** Get the head SHA and branch; compare with the local branch (it may
   have been rebased or force-pushed, or another branch is checked out). Never disturb the
   user's working tree: read reviewed code with `git show <sha>:<path>`, and in phase 2 work in
   a `git worktree` unless the PR branch is checked out and clean.
2. **Fetch the review:** every review's summary body (a bot overview can list issues with no
   inline comment) and every unresolved thread — thread id, first comment id, author, path,
   line, the commit it was made on, replies. Outdated is not fixed.
3. **Verify each comment against the code**, not its own description:
   - Read the cited lines, then what settles the claim: the function, its caller, the
     dependency version that package actually resolves (nested `node_modules` can differ).
   - Verdict: **valid**, **partly valid**, **not valid**, **already addressed** or
     **question**, with file:line evidence.
   - Grep for the same mistake elsewhere; the fix covers every instance and names the source
     of the wrong idea (a doc, a template).
   - If the code contradicts the comment, say so. Don't change code just to satisfy a reviewer.
4. **Write the plan** in the format of `references/plan-format.md` and stop. End with the
   user's decisions: which fixes, out-of-scope items (fix or ticket), commit strategy (new
   commit, or fold and force-push), and whether to reply and resolve.

## Phase 2 — Act (after the go-ahead)

The go-ahead covers only the approved steps; committing, pushing, force-pushing, posting and
resolving each need that yes.

1. **Fix** to the original change's bar: repo rules, a test per behaviour change, regression
   cases when fixing a check. Note new findings instead of silently fixing them.
2. **Verify** with the repo's gates and the formatter on changed files; revert unrelated files
   the formatter touched. Reproduce a failed CI check the way CI runs it, before and after.
3. **Commit** per the repo's rules (commit linter, ticket key, no unused trailers):
   - **New commit:** one, naming the review it addresses.
   - **Fold:** follow `references/folding-commits.md`.
4. **Push.** Folded history: `git push --force-with-lease=<branch>:<old head sha>`, never a
   bare `--force`.
5. **Reply to every thread** after the push: lead with the verdict ("Agreed:", "Partly:",
   "Not changed:"), say what changed and where, end with the commit SHA. Two or three sentences
   of evidence; no thanks or apologies.
6. **Resolve** bot threads you fixed. Human threads: reply and leave resolving to the
   reviewer unless the user says otherwise. Never resolve a not-valid or question thread
   without the user's say-so.
7. **Watch CI** on the new head to the end.

## Report

Per comment: the fix and its commit. Then checks run with results, how it was pushed, threads
replied to and resolved, CI's result, and leftovers (out-of-scope bugs, open threads and why).

## Gotchas

- A summary-only issue (review body, no thread) gets a PR-level comment.
- A bot re-reviewing after the push is a new round.
- When folding, update a commit message the fix makes wrong.
- Sub-agents don't load skills: paste the exact commands into their prompt.
