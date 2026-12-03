# Folding review fixes into the existing commits

Use this when the user wants the PR's history to read as if the fixes were always there,
instead of a "fix review comments" commit on top. It rewrites published history, so it ends in
a force-push and needs the user's explicit yes.

## 1. Map each changed file to its target commit

Fold each file into the **last** PR commit that touched it. Autosquash replays the later
commits on top of the folded one; folding into an earlier commit whose lines a later commit
also changed is what makes a rebase conflict.

```bash
BASE=$(git merge-base origin/<base branch> HEAD)   # or <first PR commit>^
for f in $(git diff --name-only); do
  echo "$(git log -1 --format=%h "$BASE"..HEAD -- "$f" || true)  $f"
done
```

A file no PR commit touched goes into the commit whose subject fits it best.

## 2. Create one fixup commit per target

Content only:

```bash
git add <files for this target>
git commit --fixup=<target sha>
```

Content and a new message, when the fix changes what the message describes. Write the message
to a file outside the repository: the first line is `amend! <the target's current subject>`,
then a blank line, then the complete new message (subject, body, ticket key). Check the new
message with the repo's commit linter first.

```bash
git add <files for this target>
GIT_EDITOR="cp /path/to/amend-message.txt" git commit --fixup=amend:<target sha>
```

## 3. Squash

```bash
before=$(git rev-parse 'HEAD^{tree}')
git rebase --autosquash "$BASE"                     # git >= 2.44
# older git: GIT_SEQUENCE_EDITOR=: git rebase -i --autosquash "$BASE"
```

## 4. Check before pushing

- The tree is unchanged: `[ "$before" = "$(git rev-parse 'HEAD^{tree}')" ]`. Folding only
  rewrites history; a different tree means content was lost or duplicated.
- The commit count is back to the original, and no subject starts with `fixup!` or `amend!`.
- Each commit's message passes the commit linter (`git log -1 --format=%B <sha> | <linter>`).
- Each fix landed in the intended commit: `git show --stat <sha>`.

## 5. Push with a lease

```bash
git push --force-with-lease=<branch>:<head sha before the fold> origin HEAD:<branch>
```

The lease names the head you rewrote; if anyone pushed since, the push is refused instead of
overwriting their work. Never use a bare `--force`.
