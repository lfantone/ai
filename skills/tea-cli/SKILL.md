---
name: tea-cli
description: Write or fix `tea` commands for Gitea older than 28 (e.g. 1.21), with fields and workarounds verified on 1.21 — PR head SHA, diff, files at a commit, reviews, unresolved threads, inline `suggestion` reviews, replies, resolving, opening PRs, issues. For Gitea 28+ use the `gt` skill.
---

# tea CLI — reliable Gitea access

## Which CLI

Check the server version first: `curl -s https://<host>/api/v1/version`.

- **Older than 28 (e.g. 1.21):** this skill and `tea`. `gt` targets Gitea 28+: on 1.21 its
  Actions commands fail, since 1.21's API has no Actions
  run endpoints, and `tea actions runs` needs 1.26. Read Actions logs in the web UI.
- **Gitea 28+:** the official `gt` skill from `gitea/cli` (`skills/gt`; `gt skill install` in
  gt 2.1+).

Standard: raw REST API + `jq`. Pinned to **Gitea 1.21.11** (fields verified against its
swagger); `tea` 0.16.

## The one rule

- **Structured data → `tea api <endpoint> | jq -r`.**
- **Never parse `tea <subcommand> -o json` or `-f`** — lossy (`tea pr ls -o json` returns
  `head: null`). Those forms are fine for actions, not reads.
- **Diff → the text endpoint**, never jq: `tea api repos/{owner}/{repo}/pulls/<index>.diff`.
- Outside the repo, pass `--repo <owner>/<repo>`. Swagger:
  `tea api https://<host>/swagger.v1.json`.

## Cheat-sheet

```bash
R="repos/{owner}/{repo}"

tea api "$R/pulls/<index>" | jq -r '.head.sha'                  # head SHA
tea api "$R/pulls/<index>" \
  | jq '{n:.number, title, state, base:.base.ref, head:.head.ref, sha:.head.sha}'
tea api "$R/pulls?state=open&limit=50" | jq --arg b "$(git branch --show-current)" \
  '.[] | select(.head.ref == $b) | {number, url: .html_url, sha: .head.sha}'  # PR for the current branch
tea api "$R/pulls/<index>.diff"                                 # diff (TEXT)
tea api "$R/contents/<path>?ref=<sha>" | jq -r '.content' | base64 -d   # file at commit

# Threads: list reviews, then each review's unresolved comments
tea api "$R/pulls/<index>/reviews" | jq -r '.[].id'
tea api "$R/pulls/<index>/reviews/<review_id>/comments" \
  | jq '[.[] | select(.resolver == null)
         | {id, review: .pull_request_review_id, path, line: (.position // .original_position), user: .user.login, body, diff_hunk}]'
```

## Field gotchas

- `position` / `original_position` are real file line numbers, not diff offsets.
- `resolver` null ⇒ unresolved. File `.content` is always base64.

## Reviews and replies

Read `references/reviews.md` before posting a review with inline suggestions or replying in a
thread: replies need the user's browser session, not the API.

## Actions

```bash
tea comment <index> "$body"                          # PR-level comment (no stdin form in 0.16)
tea pr resolve <comment id>                          # resolve a thread
tea pr create --title '<title>' --description-file - [--draft] <<'EOF'   # open a PR
...
EOF
tea api "repos/{owner}/{repo}/issues/<n>" | jq '{title, body}'  # issue; then .../comments
tea issues create --title '<title>' --description-file -       # or: tea issues edit <n>
```

Resolve a thread only when the issue is actually gone — never because a line moved. Skip
threads whose `resolver` is set.

Sub-agents don't load skills: paste the exact commands they need into the spawn prompt.
