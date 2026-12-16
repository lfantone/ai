---
description: Verify the change in a running app — browser or Bruno scenarios, PASS/FAIL per criterion.
argument-hint: "[local | env URL] [slug]"
---

Target: $ARGUMENTS. Work root, one folder per repo shared by every worktree:

```bash
W=~/.agents/work/$(basename "$(git rev-parse --path-format=absolute --git-common-dir | sed 's|/\.git$||')")
```

Work dir: `<work root>/<slug>/`. Slug: given, else the branch name's, else the newest folder
there. Criteria come from `ticket.md`, surfaces from the test plan; else ask what proves the change.

## 1. Environment

Read the target given, the plan's **Verify environment**, `environment.md` in the work root,
then `AGENTS.md`; the earlier one wins, and no target means local. Never ask what they settle:
start what is down their way. Reuse a running app server only if its process runs from this
checkout; else start your own on a free port.

HARD STOP only for a missing fact or a failed start: ask once for everything, and save it in
`environment.md` (never a secret, only where it lives). Never assume a shared environment is
disposable: mutating scenarios there need a yes for this ticket, never saved. Start or stop
nothing outside local.

Web sign-in: open BASE_URL with the browser tools; only if signed out or on the wrong account,
sign in as the named one if it is a local test account `environment.md` allows, else ask the
user. `Ditto` reuses that session; API scenarios need their own credential (`bruno-cli`), else
`BLOCKED`.

## 2. Scenarios

Keep them in `verify.md`, reusing existing ones: one or more per AC, plus edge cases:

```text
V1 · web|api|cli · mutating: yes|no · AC1
  pre: <setup, or none>
  steps: <numbered, concrete>
  expect: <one observable result>
```

- Literal values, no placeholders.
- One outcome per expect, one surface per scenario.
- No conditional steps; a missing mechanism is "not verifiable here".

Wait for a yes only when mutating runs aren't settled above.

## 3. Run

- Your server: in the background, poll health ~60 s, stop it after.
- api: the `bruno-cli` skill; collection in the work dir's `bruno/`. A sign-in failure
  is `BLOCKED`, not FAIL. cli: compare output with expect.
- web: spawn `Ditto` with BASE_URL, its scenarios, and whether it may mutate. On
  `blocked`, check routes over HTTP and say so.
- Run api and web in parallel; retry a flake once.

## 4. Report

Append a dated run to `verify.md`: environment, the working tree's id (below), one line per
scenario (`V<n>: PASS | FAIL | BLOCKED — <evidence or reason>`), then PASS / FAIL / NOT
VERIFIED per AC (also when BLOCKED), plus warnings.

```bash
I=$(mktemp) && cp "$(git rev-parse --git-path index)" "$I" && GIT_INDEX_FILE=$I git add -A && GIT_INDEX_FILE=$I git write-tree; rm -f "$I"
```

Fix nothing here: failures go to `/implement <slug>`; all green → `/publish <slug>`. Offer to
post the verdict to the ticket — only on an explicit yes.
