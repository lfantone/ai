# Plan format

```markdown
<one-line summary: N comments, how many valid, any that reach further than flagged>

**Before the plan:** <branch moved, other checkout, CI state — only if relevant>

## The N comments

**1. <the claim in a few words> (`<path>`). <Verdict>.**

- **What's wrong:** <what the code actually does, with file:line>
- **Same problem elsewhere:** <other files, or omit>
- **Fix:** <the concrete change>

## Action plan

1. <ordered steps: worktree, fixes grouped by comment, tests, gates, commit, push, replies>

<the decisions for the user, as questions>
```
