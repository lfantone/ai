# Reviews and replies on Gitea 1.21

## Posting a review with inline suggestions

`tea comment` and `tea pr review` cannot attach line suggestions (`tea pr review` is
interactive-only). Use the API:

````bash
tea api -X POST "repos/{owner}/{repo}/pulls/<index>/reviews" -d @- <<'JSON'
{ "event": "COMMENT",
  "commit_id": "<head sha>",
  "body": "<overall summary>",
  "comments": [
    { "path": "<file>", "new_position": <new-file line>,
      "body": "<comment text>\n\n```suggestion\n<replacement>\n```" }
  ] }
JSON
````

- `new_position` is the new-file line number (Gitea `NewLineNum`).
- `event: "COMMENT"` neither approves nor blocks; `commit_id` pins the reviewed commit.
- **Single line only:** 1.21 has no range, so a suggestion replaces one line. Put
  multi-line fixes in the summary or split them into single-line suggestions.
- The response returns created comment `id`s — keep them to resolve threads later.

## Replying to a thread

The API can't: a new review at the thread's line opens a new thread. Replies go through the web
route, as the user, with their browser session:

1. Ask the user to save their `i_like_gitea` cookie's value in `~/.config/tea/web-session`
   (mode 600) themselves. Never take it in chat, print it, or put it on a command line. A
   redirect to `/user/login` means it expired: ask again.
2. Post it: `reply` is the thread's `review` id, `line` its line, `side` `previous` for a thread
   on the old side. The CSRF token comes from the page.

```bash
H="https://<host>/<owner>/<repo>/pulls/<index>/files"
K="cookie = \"i_like_gitea=$(< ~/.config/tea/web-session)\""
csrf=$(curl -sK- "$H" <<<"$K" | grep -oP "csrfToken: '\K[^']+")
curl -sK- -o /dev/null -w '%{http_code}\n' "$H/reviews/comments" <<<"$K" \
  --data-urlencode "_csrf=$csrf" -d origin=timeline -d side=proposed -d line=<line> \
  --data-urlencode "path=<path>" --data-urlencode "content=<reply>" \
  -d reply=<review id> -d single_review=true      # 200: posted; a redirect: refused
```

An outdated thread (`position` 0, its line gone at head): a PR-level `tea comment` quoting it
(`> <original>`, then the reply).
