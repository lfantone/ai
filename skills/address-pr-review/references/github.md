# GitHub specifics

Commands follow the `gh-cli` skill. This page adds what answering a review needs on top.

## Who reviewed

Copilot's login depends on the API: `copilot-pull-request-reviewer[bot]` on a REST review,
`Copilot` on a REST inline comment, and `copilot-pull-request-reviewer` in GraphQL. Its review
body is an overview ("N open issues"); check that each listed issue has an inline thread, and
answer any that doesn't with a PR-level comment.

```bash
R="repos/{owner}/{repo}"
gh api "$R/pulls/<n>/reviews" \
  --jq '.[] | {id, user: .user.login, state, commit: .commit_id[0:9], body}'
```

## Threads with the ids you need

Replying uses the REST id of the thread's first comment; resolving uses the thread's GraphQL
node id. Fetch both at once, with the commit and line the reviewer actually saw:

```bash
gh api graphql -F owner='{owner}' -F repo='{repo}' -F pr=<n> -f query='
  query($owner:String!,$repo:String!,$pr:Int!){
    repository(owner:$owner,name:$repo){ pullRequest(number:$pr){
      reviewThreads(first:100){ nodes{
        id isResolved isOutdated path line originalLine
        comments(first:50){ nodes{ databaseId author{login} body originalCommit{oid} } } } } } } }' \
  --jq '.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved|not)
        | {thread: .id, comment: .comments.nodes[0].databaseId, path, isOutdated,
           line: (.line // .originalLine), reviewed: .comments.nodes[0].originalCommit.oid[0:9],
           author: .comments.nodes[0].author.login,
           comments: [.comments.nodes[] | {author: .author.login, body}]}'
```

`originalCommit` and `originalLine` are what the reviewer saw. `commit` and `line` follow the
comment to the current head and are null once the line changed, so after a push or force-push
they no longer point at the reviewed code. Read it with `git show <reviewed>:<path>`.

More than 100 threads: page with `reviewThreads(first:100, after:$cursor)` and
`pageInfo{hasNextPage endCursor}`.

## Reply and resolve

Use the `gh-cli` commands. For several threads, loop over a list of
`[comment id, thread id, body]` in a script and print each result, so a failure is visible.

## CI

```bash
gh pr checks <n> --watch --interval 30      # blocks until every check finishes
gh pr checks <n>                            # then list anything not pass/skipping
```

Run the watch in the background and report when it ends.
