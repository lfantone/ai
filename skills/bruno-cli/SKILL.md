---
name: bruno-cli
description: Author and run Bruno API collections with the `bru` CLI — scenarios as re-runnable YAML request files with declarative asserts, run against an environment, JSON report parsed with jq. Use when verifying an API end to end, building a ticket's QA collection, or re-running API checks locally or in CI.
---

# Bruno CLI — API verification as artifacts

A collection is a folder of plain-text YAML files (the OpenCollection format) you can commit,
re-run, and hand to CI. Verified against **`@usebruno/cli` 4.4** (`npx --yes @usebruno/cli`
when `bru` is missing).

## The one rule

Scenarios live as request files with declarative assertions; runs produce a JSON report parsed
with `jq`. Never parse the human table output or re-derive assertions in prose — a
re-verification is one `bru run`.

## Collection scaffold

```
<collection>/
├── opencollection.yml      # opencollection: 1.0.0 / info: { name: <name> }
├── environments/
│   └── local.yml           # name: local / variables: [{ name: baseUrl, value: http://localhost:3000 }]
└── users/
    ├── folder.yml          # optional: info: { name: users, seq: 1 }
    └── v1-create-user.yml  # one request per scenario
```

One request file per scenario (`info.seq` orders the run):

```yaml
info:
  name: V1 create user
  type: http
  seq: 1

http:
  method: POST
  url: "{{baseUrl}}/api/users"
  body:
    type: json
    data: |-
      { "name": "Ada" }

runtime:
  assertions:
    - expression: res.status
      operator: eq
      value: "201"
    - expression: res.body.name
      operator: eq
      value: Ada
  actions:
    - type: set-variable
      phase: after-response
      selector:
        expression: res.body.id
        method: jsonq
      variable:
        name: userId
        scope: runtime
  scripts:
    - type: tests
      code: |-
        test("returns an id", function () {
          expect(res.getBody().id).to.be.a("string");
        });
```

- `runtime.assertions` cover `res.status` and `res.body.<path>` with `eq`, `neq`, `contains`,
  `gt`…; use a `tests` script (chai `expect`) only for what assertions can't express.
- Chain with a `set-variable` action as above, then `{{userId}}` in later requests.
- Headers are a list: `http.headers: [{ name: x-api-key, value: "{{key}}" }]`. `body.type: json`
  sets `content-type` itself.
- Add `disabled: true` to a header, assertion or variable to switch it off.
- Other script types: `before-request`, `after-response`.

## Running

```bash
bru run --env local --reporter-json report.json          # whole collection, seq order
bru run users/v1-create-user.yml --env local             # one request
bru run users -r --env local                             # a folder, recursive
bru run --env local --env-var baseUrl=https://stage.example.com   # override a var
bru run --tests-only --bail                              # asserted requests only; stop on first failure
```

A non-zero exit code means something failed — usable as a gate.

## Parsing the report

```bash
jq '.[0].summary' report.json
jq '.[0].results[]
    | {req: .request.url, status: .response.status,
       asserts: [.assertionResults[]? | {lhs: .lhsExpr, status, error}],
       tests:   [.testResults[]?      | {desc: .description, status, error}]}' report.json
```

Report failing lines (`status: "fail"` + `error`) as evidence, never full response bodies.

## Gotchas

- `bru run` must execute at the collection root (`opencollection.yml`, or `bruno.json` for a
  legacy collection); elsewhere it prints "You can run only at the root of a collection".
- The root file decides the format: a YAML collection reads only `.yml` files, a legacy
  `bruno.json` one only `.bru`. A file in the other format is silently skipped. Extend an
  existing `.bru` collection in `.bru`; the CLI has no converter (the Bruno app does).
- Quote any value that starts with `{{` (`url: "{{baseUrl}}/x"`, `value: "{{userId}}"`):
  unquoted, YAML reads it as a map.
- Scripts run in Safe Mode: no npm packages or filesystem. Pass `--sandbox=developer` only when a
  test truly needs it.
- No secrets in committed environment files or on the command line (`--env-var` shows in the
  process list): read them from the process environment, `{{process.env.NAME}}`.

## References

- Read `references/signed-in-requests.md` when a request needs a signed-in user or a token.
