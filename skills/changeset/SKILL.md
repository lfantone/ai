---
name: changeset
description: Write a product-facing changeset (.changeset/*.md) for a repo using Changesets. Use when a change to a published package or app needs a changeset, or when asked to write, fix or review one.
---

# Writing a changeset

A changeset is release-note text for end users, not a commit message.

## Rules

- **Describe the product, not the code.** Say what people can now do, or what stopped being
  broken. No file names, function names, operation IDs, commit types (`fix(scope):`) or ticket
  keys.
- **Plain, friendly tone.** Write it as if telling a colleague. Name the feature by what users
  call it (for example "the booking assistant").
- **Short and concrete.** One to three sentences: what is added or fixed, then the benefit.
- **Benefit last.** End with what gets better for them, for example "so people can ask about
  failed logins again".
- **No internal cause stories.** Skip phrases like "a naming mistake in...". Say the symptom
  users had, if it helps.
- **Never include** secrets, emails, IPs or internal URLs.

## Format

- File: `.changeset/<short-kebab-name>.md`.
- Front matter lists every affected workspace (changesets don't cascade), each with:
  - `patch`: fixes
  - `minor`: new user-visible capability
  - `major`: breaking change
- Then a blank line and the description.
- Run Prettier on the file (it uses double quotes in the front matter).
- Check with `changeset status --since=origin/main` through the repo's package manager.

## Example

```markdown
---
"@acme/assistant": patch
---

The booking assistant can answer questions about sign-in problems again. It looks at failed
logins without showing emails or IP addresses.
```

## Check

- Would a non-developer understand it?
- Does it say what the user gains?
- Does every changed workspace appear in the front matter?
