import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  agentName,
  commandFor,
  type Conductor,
  createHerdrConductor,
  type Deps,
  HerdrError,
  INHERITED_ENV,
  inheritedEnv,
  EFFORTS,
  KINDS,
  type Kind,
  LANE_PHASES,
  type PhaseRecord,
  phaseRecords,
  resumePhase,
  OPENCODE_MODELS,
  opencodeModel,
  type Options,
  type Outcome,
  PHASES,
  parseArgs,
  parseVerdict,
  type Role,
  ROLE_MODELS,
  ROLES,
  roleBrief,
  SUBTASKS_FILE,
  splitSummary,
  runPipeline,
  STAGES,
  summary,
  workspaceLabel,
  type Verdict,
} from "../skills/swarm/scripts/swarm.ts";

const OPTIONS: Options = {
  slug: "OC-1",
  ticket: "OC-1",
  kind: "claude",
  from: "investigate",
  rounds: 3,
  verify: "local",
  models: ROLE_MODELS,
};

const ALL_ROLES = Object.keys(ROLES) as Role[];

/** A step as the pipeline asked for it: the role and the command it ran. */
type Step = [Role, string];

/** The step a phase runs, built from the phase table so the tests follow it. */
function stepOf(phase: (typeof PHASES)[number], options = OPTIONS): Step {
  return [STAGES[phase].role, commandFor(phase, options)];
}

/**
 * A conductor whose roles answer from a script: `lines[role]` holds the done-file lines each role
 * writes, in order; a role with nothing scripted writes its stage's pass verdict.
 */
function scriptedConductor(lines: Partial<Record<Role, string[]>>) {
  const queues = new Map(Object.entries(lines).map(copyQueue));
  const steps: Step[] = [];
  const conductor: Conductor = {
    async step(role, command) {
      steps.push([role, command]);
      const line = queues.get(role)?.shift() ?? passOf(role);
      return parseVerdict(line) as Verdict;
    },
    log() {},
  };
  return { conductor, steps };
}

/** A queue entry whose list the conductor can consume without touching the caller's array. */
function copyQueue([role, list]: [string, string[] | undefined]): [string, string[]] {
  return [role, [...(list ?? [])]];
}

/** The verdict that passes the stage a role runs. */
function passOf(role: Role): string {
  const phase = PHASES.find(function runsAs(candidate) {
    return STAGES[candidate].role === role;
  });
  return phase ? STAGES[phase].pass : "DONE";
}

test("runPipeline: a clean run walks every phase once and ends ready to publish", async () => {
  // Arrange
  const { conductor, steps } = scriptedConductor({});

  // Act
  const outcome = await runPipeline(OPTIONS, conductor);

  // Assert
  assert.deepEqual(outcome, { status: "ready", phase: "publish" });
  assert.deepEqual(
    steps,
    PHASES.map((phase) => stepOf(phase)),
  );
});

test("runPipeline: a retry verdict sends the phase to the developer and runs it again", async () => {
  // Arrange
  const { verify, inspect } = STAGES;
  const { conductor, steps } = scriptedConductor({
    [verify.role]: [`${verify.retry} V2 failed`, verify.pass],
    [inspect.role]: [`${inspect.retry} one must-fix`, inspect.pass],
  });

  // Act
  const outcome = await runPipeline({ ...OPTIONS, from: "verify" }, conductor);

  // Assert
  assert.equal(outcome.status, "ready");
  assert.deepEqual(steps, [
    stepOf("verify"),
    stepOf("implement"),
    stepOf("verify"),
    stepOf("inspect"),
    stepOf("implement"),
    stepOf("inspect"),
  ]);
});

test("runPipeline: a phase still failing after the last round ends exhausted with its verdict and reason", async () => {
  // Arrange
  const { verify } = STAGES;
  const { conductor, steps } = scriptedConductor({
    [verify.role]: [`${verify.retry} V1`, `${verify.retry} V2 still red`],
  });

  // Act
  const outcome = await runPipeline({ ...OPTIONS, from: "verify", rounds: 2 }, conductor);

  // Assert
  assert.deepEqual(outcome, {
    status: "exhausted",
    phase: "verify",
    verdict: verify.retry,
    reason: "V2 still red",
  });
  assert.deepEqual(steps, [stepOf("verify"), stepOf("implement"), stepOf("verify")]);
});

test("runPipeline: BLOCKED ends the pipeline as blocked without involving the developer", async () => {
  // Arrange
  const { conductor, steps } = scriptedConductor({
    [STAGES.verify.role]: ["BLOCKED staging sign-in expired"],
  });

  // Act
  const outcome = await runPipeline({ ...OPTIONS, from: "verify" }, conductor);

  // Assert
  assert.deepEqual(outcome, {
    status: "blocked",
    phase: "verify",
    verdict: "BLOCKED",
    reason: "staging sign-in expired",
  });
  assert.deepEqual(steps, [stepOf("verify")]);
});

test("runPipeline: any other verdict stops the pipeline at the phase that gave it", async () => {
  // Arrange
  const { conductor, steps } = scriptedConductor({
    [STAGES.plan.role]: ["STOPPED user wants a smaller scope"],
  });

  // Act
  const outcome = await runPipeline(OPTIONS, conductor);

  // Assert
  assert.deepEqual(outcome, {
    status: "stopped",
    phase: "plan",
    verdict: "STOPPED",
    reason: "user wants a smaller scope",
  });
  assert.deepEqual(steps, [stepOf("investigate"), stepOf("plan")]);
});

test("runPipeline: a developer who stops during a fix ends the pipeline at implement", async () => {
  // Arrange
  const { conductor } = scriptedConductor({
    [STAGES.verify.role]: [`${STAGES.verify.retry} V3`],
    [STAGES.implement.role]: ["STOPPED"],
  });

  // Act
  const outcome = await runPipeline({ ...OPTIONS, from: "verify" }, conductor);

  // Assert
  assert.deepEqual(outcome, {
    status: "stopped",
    phase: "implement",
    verdict: "STOPPED",
    reason: "",
  });
});

test("commandFor: the ticket, slug, and verify target reach the commands", () => {
  // Arrange
  const options: Options = {
    ...OPTIONS,
    slug: "logout",
    ticket: "add a logout button",
    verify: "env https://staging.example.com",
  };

  // Act
  const commands = PHASES.map((phase) => commandFor(phase, options));

  // Assert
  assert.deepEqual(commands, [
    "/investigate add a logout button",
    "/plan logout",
    "/implement logout",
    "/verify env https://staging.example.com logout",
    "/inspect",
  ]);
});

test("parseArgs: turns the command line into options, with defaults", () => {
  // Arrange
  const argvs = [
    ["OC-12"],
    ["logout", "add", "a", "logout", "button", "--rounds", "2"],
    ["OC-12", "--kind", "opencode", "--from", "verify", "--verify", "env https://x.test"],
  ];

  // Act
  const parsed = argvs.map(parseArgs);

  // Assert
  assert.deepEqual(parsed, [
    {
      slug: "OC-12",
      ticket: "OC-12",
      kind: "claude",
      from: "investigate",
      rounds: 3,
      verify: "local",
      models: ROLE_MODELS,
      parallel: 3,
    },
    {
      slug: "logout",
      ticket: "add a logout button",
      kind: "claude",
      from: "investigate",
      rounds: 2,
      verify: "local",
      models: ROLE_MODELS,
      parallel: 3,
    },
    {
      slug: "OC-12",
      ticket: "OC-12",
      kind: "opencode",
      from: "verify",
      rounds: 3,
      verify: "env https://x.test",
      models: ROLE_MODELS,
      parallel: 3,
    },
  ]);
});

test("parseArgs: rejects a missing or invalid slug, unknown options, and out-of-range values", () => {
  // Arrange
  const argvs = [
    [],
    ["../etc"],
    ["OC-1", "--from", "ship"],
    ["OC-1", "--kind", "codex"],
    ["OC-1", "--rounds", "0"],
    ["OC-1", "--rounds"],
    ["OC-1", "--yolo"],
    ["OC-1", "--parallel", "0"],
    ["OC-1", "--model", "boss=opus"],
    ["OC-1", "--model", "verifier"],
    ["OC-1", "--model", "verifier="],
    ["OC-1", "--effort", "reviewer=extreme"],
  ];

  // Act
  const accepted = argvs.filter((argv) => {
    try {
      parseArgs(argv);
      return true;
    } catch {
      return false;
    }
  });

  // Assert
  assert.deepEqual(accepted, []);
});

test("agentName: is a valid, distinct herdr name for every role, whatever the slug", () => {
  // Arrange
  const slugs = ["OC-123", "gh-7", "1-very.long.slug-for-a-very-long-feature-name"];

  // Act
  const names = slugs.map((slug) => ALL_ROLES.map((role) => agentName(slug, role)));

  // Assert
  assert.deepEqual(
    names.flat().filter((name) => !/^[a-z][a-z0-9_-]{0,31}$/.test(name)),
    [],
  );
  assert.deepEqual(
    names.filter((perSlug) => new Set(perSlug).size !== ALL_ROLES.length),
    [],
  );
});

test("roleBrief: is one line naming the slug, the done file, and every verdict of the role", () => {
  // Arrange
  const slug = "OC-9";
  const doneFile = (role: Role) => `/w/${slug}/swarm/${role}.done`;

  // Act
  const briefs = ALL_ROLES.map((role) => ({
    role,
    text: roleBrief(role, slug, doneFile(role)),
  }));

  // Assert
  assert.deepEqual(
    briefs
      .filter(
        ({ role, text }) =>
          text.includes("\n") ||
          !text.includes(slug) ||
          !text.includes(doneFile(role)) ||
          !Object.keys(ROLES[role].verdicts).every((word) => text.includes(word)),
      )
      .map(({ role }) => role),
    [],
  );
});

test("parseVerdict: the first word is the verdict and the rest of the first line the reason", () => {
  // Arrange
  const lines = [
    "done\n",
    "FAIL V2, V5: login redirect loops",
    "PASS: all 6 scenarios green\nextra notes",
    "**CLEAN** — two nits left",
    "  changes   ",
  ];

  // Act
  const parsed = lines.map(parseVerdict);

  // Assert
  assert.deepEqual(parsed, [
    { verdict: "DONE", reason: "" },
    { verdict: "FAIL", reason: "V2, V5: login redirect loops" },
    { verdict: "PASS", reason: "all 6 scenarios green" },
    { verdict: "CLEAN", reason: "two nits left" },
    { verdict: "CHANGES", reason: "" },
  ]);
});

test("parseVerdict: caps the reason and finds nothing in an empty or wordless file", () => {
  // Arrange
  const long = `FAIL ${"x".repeat(500)}`;
  const empty = [null, "", "  \n ", "**"];

  // Act
  const capped = parseVerdict(long);
  const nothing = empty.map(parseVerdict);

  // Assert
  assert.equal(capped?.reason.length, 200);
  assert.deepEqual(nothing, [null, null, null, null]);
});

test("summary: names the slug, carries the verdict and reason, and gives the command that resumes", () => {
  // Arrange
  const outcomes: Outcome[] = [
    {
      status: "blocked",
      phase: "verify",
      verdict: "BLOCKED",
      reason: "no dev server",
    },
    {
      status: "exhausted",
      phase: "inspect",
      verdict: "CHANGES",
      reason: "2 must-fix open",
    },
    {
      status: "stopped",
      phase: "plan",
      verdict: "STOPPED",
      reason: "smaller scope",
    },
  ];

  // Act
  const texts = outcomes.map((outcome) => ({
    outcome,
    text: summary(outcome, "OC-1"),
  }));
  const ready = summary({ status: "ready", phase: "publish" }, "OC-1");

  // Assert
  assert.deepEqual(
    texts
      .filter(
        ({ outcome, text }) =>
          !text.includes(outcome.verdict ?? "") ||
          !text.includes(outcome.reason ?? "") ||
          !text.endsWith(`swarm OC-1 --from ${outcome.phase}`),
      )
      .map(({ outcome }) => outcome.status),
    [],
  );
  assert.ok(ready.includes("/publish OC-1"));
});

/** One recorded herdr call. */
type Call = string[];

/**
 * A fake herdr: records every call and answers from fixed responses. `onWait` hooks run in order
 * on each `agent wait`, so a test decides when the role's done file appears. `startErrors` are
 * thrown by the first `agent start` calls, in order.
 */
function fakeHerdr({
  onWait = [],
  agents = [],
  startErrors = [],
}: {
  onWait?: ((files: Map<string, string>) => void)[];
  agents?: { name: string }[];
  startErrors?: HerdrError[];
} = {}) {
  const calls: Call[] = [];
  const started: { name: string }[] = [];
  const workspaces: { label: string; workspace_id: string }[] = [];
  const waits = [...onWait];
  const errors = [...startErrors];
  const files = new Map<string, string>();

  async function herdr<T>(args: string[]): Promise<T> {
    calls.push(args);
    const [group, verb] = args;
    if (group === "agent" && verb === "start" && errors.length) throw errors.shift();
    if (group === "agent" && verb === "start") started.push({ name: args[2] as string });
    if (group === "agent" && verb === "wait") waits.shift()?.(files);
    if (group === "workspace" && verb === "create")
      workspaces.push({ label: valueAfter(args, "--label") ?? "", workspace_id: "w9" });
    return respond(group, verb) as T;
  }

  function respond(group: string, verb: string): unknown {
    if (group === "agent" && verb === "get") return { agent: { agent_status: "idle" } };
    if (group === "agent" && verb === "list") return { agents: [...agents, ...started] };
    if (group === "workspace" && verb === "list") return { workspaces };
    if (group === "workspace" && verb === "create")
      return {
        workspace: { workspace_id: "w9" },
        tab: { tab_id: "w9:t1" },
        root_pane: { pane_id: "w9:p0" },
      };
    if (group === "tab" && verb === "create")
      return { root_pane: { pane_id: `w9:p${calls.length}` } };
    return {};
  }

  const deps: Deps = {
    herdr,
    files: {
      async read(file) {
        return files.get(file) ?? null;
      },
      async write(file, text) {
        files.set(file, text);
      },
      async modified(file) {
        return files.has(file) ? 0 : null;
      },
      async remove(file) {
        files.delete(file);
      },
      async mkdir() {},
    },
    async sleep() {},
    log() {},
  };
  return { calls, files, deps };
}

const DONE_DIR = "/w/OC-1/swarm";

function conductorFor(
  herdr: ReturnType<typeof fakeHerdr>,
  kind: Kind = "claude",
  env?: Record<string, string>,
) {
  return createHerdrConductor(
    { slug: "OC-1", repo: "/repo", workDir: "/w", kind, env },
    herdr.deps,
  );
}

/** Starts every role's agent, one after the other, as the pipeline would on their first commands. */
function startAll(conductor: ReturnType<typeof conductorFor>): Promise<void> {
  return ALL_ROLES.reduce(
    (chain, role) => chain.then(() => conductor.ensure(role)),
    Promise.resolve(),
  );
}

/** The texts submitted to one agent, in order. */
function promptsTo(calls: Call[], name: string): string[] {
  return calls
    .filter(([group, verb, target]) => group === "agent" && verb === "prompt" && target === name)
    .map(([, , , text]) => text);
}

/** The calls of one herdr command group and verb. */
function callsOf(calls: Call[], group: string, verb: string): Call[] {
  return calls.filter(([g, v]) => g === group && v === verb);
}

test("step: resolves with the verdict and reason the role writes", async () => {
  // Arrange
  const herdr = fakeHerdr({
    onWait: [(files) => files.set(`${DONE_DIR}/dev.done`, "done: 3 units, tests green\n")],
  });

  // Act
  const result = await conductorFor(herdr).step("dev", "/implement OC-1");

  // Assert
  assert.deepEqual(result, { verdict: "DONE", reason: "3 units, tests green" });
});

test("step: a fresh role gets a new session, then its brief, then the command", async () => {
  // Arrange
  const claude = fakeHerdr({
    onWait: [(files) => files.set(`${DONE_DIR}/dev.done`, "DONE")],
  });
  const opencode = fakeHerdr({
    onWait: [(files) => files.set(`${DONE_DIR}/dev.done`, "DONE")],
  });
  const name = agentName("OC-1", "dev");

  // Act
  await conductorFor(claude, "claude").step("dev", "/implement OC-1");
  await conductorFor(opencode, "opencode").step("dev", "/implement OC-1");

  // Assert
  assert.deepEqual(promptsTo(claude.calls, name), [
    KINDS.claude.newSession,
    roleBrief("dev", "OC-1", `${DONE_DIR}/dev.done`),
    "/implement OC-1",
  ]);
  assert.deepEqual(promptsTo(opencode.calls, name), [
    KINDS.opencode.newSession,
    roleBrief("dev", "OC-1", `${DONE_DIR}/dev.done`),
    "/implement OC-1",
  ]);
});

test("step: the verifier keeps its session across rounds", async () => {
  // Arrange
  const herdr = fakeHerdr({
    onWait: [(files) => files.set(`${DONE_DIR}/verifier.done`, "PASS")],
  });

  // Act
  await conductorFor(herdr).step("verifier", "/verify local OC-1");

  // Assert
  assert.deepEqual(promptsTo(herdr.calls, agentName("OC-1", "verifier")), [
    roleBrief("verifier", "OC-1", `${DONE_DIR}/verifier.done`),
    "/verify local OC-1",
  ]);
});

test("step: a role that settles without a verdict calls the user once and waits for the answer", async () => {
  // Arrange — settles asking a question; the user answers; then it writes its verdict.
  const herdr = fakeHerdr({
    onWait: [() => {}, () => {}, (files) => files.set(`${DONE_DIR}/verifier.done`, "PASS")],
  });

  // Act
  const result = await conductorFor(herdr).step("verifier", "/verify local OC-1");

  // Assert
  assert.equal(result.verdict, "PASS");
  assert.equal(callsOf(herdr.calls, "notification", "show").length, 1);
});

test("step: a verdict left from an earlier run is not mistaken for this one", async () => {
  // Arrange
  const herdr = fakeHerdr({
    onWait: [() => {}, () => {}, (files) => files.set(`${DONE_DIR}/reviewer.done`, "CLEAN")],
  });
  herdr.files.set(`${DONE_DIR}/reviewer.done`, "CHANGES");

  // Act
  const result = await conductorFor(herdr).step("reviewer", "/inspect");

  // Assert
  assert.equal(result.verdict, "CLEAN");
});

test("setup: opens the slug's workspace and starts one agent of the chosen kind per role", async () => {
  // Arrange
  const claude = fakeHerdr();
  const opencode = fakeHerdr();

  // Act
  await startAll(conductorFor(claude, "claude"));
  await startAll(conductorFor(opencode, "opencode"));

  // Assert
  const started = (calls: Call[]) => callsOf(calls, "agent", "start").map(([, , name]) => name);
  const kinds = (calls: Call[]) =>
    callsOf(calls, "agent", "start").map((call) => call[call.indexOf("--kind") + 1]);
  assert.equal(callsOf(claude.calls, "workspace", "create").length, 1);
  assert.deepEqual(
    started(claude.calls),
    ALL_ROLES.map((role) => agentName("OC-1", role)),
  );
  assert.deepEqual(
    kinds(claude.calls),
    ALL_ROLES.map(() => "claude"),
  );
  assert.deepEqual(
    kinds(opencode.calls),
    ALL_ROLES.map(() => "opencode"),
  );
});

test("setup: reuses the agents that are still running", async () => {
  // Arrange
  const herdr = fakeHerdr({
    agents: ALL_ROLES.map((role) => ({ name: agentName("OC-1", role) })),
  });

  // Act
  await startAll(conductorFor(herdr));

  // Assert
  assert.deepEqual(callsOf(herdr.calls, "agent", "start"), []);
  assert.deepEqual(callsOf(herdr.calls, "workspace", "create"), []);
});

test("setup: retries a start that fails while the tab's shell gets ready", async () => {
  // Arrange
  const herdr = fakeHerdr({
    startErrors: [new HerdrError("pane_not_ready", "shell busy")],
  });

  // Act
  await startAll(conductorFor(herdr));

  // Assert
  assert.equal(callsOf(herdr.calls, "agent", "start").length, ALL_ROLES.length + 1);
});

test("setup: an agent stopped at startup calls the user instead of failing", async () => {
  // Arrange
  const herdr = fakeHerdr({
    startErrors: [new HerdrError("agent_not_ready", "trust prompt")],
  });

  // Act
  await startAll(conductorFor(herdr));

  // Assert
  assert.equal(callsOf(herdr.calls, "notification", "show").length, 1);
  assert.equal(callsOf(herdr.calls, "agent", "start").length, ALL_ROLES.length);
});

test("setup: a name already taken by another agent is an error", async () => {
  // Arrange
  const herdr = fakeHerdr({
    startErrors: [new HerdrError("agent_name_taken", "po-oc-1")],
  });

  // Act
  const setup = conductorFor(herdr).ensure("po");

  // Assert
  await assert.rejects(setup, HerdrError);
});

test("inheritedEnv: keeps only the inherited variables that are set", () => {
  // Arrange
  const [name] = INHERITED_ENV;
  const environments = [
    { [name]: "/home/me/.claude-other", HOME: "/home/me", PATH: "/usr/bin" },
    { HOME: "/home/me" },
    { [name]: "" },
  ];

  // Act
  const inherited = environments.map(inheritedEnv);

  // Assert
  assert.deepEqual(inherited, [{ [name]: "/home/me/.claude-other" }, {}, {}]);
});

/** The `--env` values of one herdr call. */
function envOf(call: Call): string[] {
  return call.flatMap((arg, index) => (call[index - 1] === "--env" ? [arg] : []));
}

test("setup: every tab and workspace it opens gets the inherited variables, and only those", async () => {
  // Arrange
  const [name] = INHERITED_ENV;
  const withEnv = fakeHerdr();
  const withoutEnv = fakeHerdr();

  // Act
  await startAll(conductorFor(withEnv, "claude", { [name]: "/home/me/.claude-other" }));
  await startAll(conductorFor(withoutEnv, "claude"));

  // Assert
  const opened = (calls: Call[]) => [
    ...callsOf(calls, "workspace", "create"),
    ...callsOf(calls, "tab", "create"),
  ];
  assert.equal(opened(withEnv.calls).length, ALL_ROLES.length);
  assert.deepEqual(
    opened(withEnv.calls).map(envOf),
    ALL_ROLES.map(() => [`${name}=/home/me/.claude-other`]),
  );
  assert.deepEqual(
    opened(withoutEnv.calls).map(envOf),
    ALL_ROLES.map(() => []),
  );
});

test("parseArgs: --model and --effort override single roles and keep the other defaults", () => {
  // Arrange
  const argv = [
    "OC-1",
    "--model",
    "verifier=opus",
    "--effort",
    "verifier=high",
    "--model",
    "reviewer=openai/gpt-6",
  ];

  // Act
  const { models } = parseArgs(argv);

  // Assert
  assert.deepEqual(models, {
    ...ROLE_MODELS,
    verifier: { model: "opus", effort: "high" },
    reviewer: { model: "openai/gpt-6", effort: ROLE_MODELS.reviewer.effort },
  });
});

test("ROLE_MODELS: every role has a model and a valid effort", () => {
  // Arrange
  const roles = ALL_ROLES;

  // Act
  const invalid = roles.filter(
    (role) =>
      !ROLE_MODELS[role]?.model ||
      !(EFFORTS as readonly string[]).includes(ROLE_MODELS[role]?.effort),
  );

  // Assert
  assert.deepEqual(invalid, []);
});

test("opencodeModel: maps a tier to its OpenCode id, keeps a full id, and adds the effort variant", () => {
  // Arrange
  const choices = [
    { model: "opus", effort: "high" },
    { model: "openai/gpt-6", effort: "low" },
  ] as const;

  // Act
  const ids = choices.map(opencodeModel);

  // Assert
  assert.deepEqual(ids, [`${OPENCODE_MODELS.opus}#high`, "openai/gpt-6#low"]);
});

/** The value after `flag` in one herdr call. */
function valueAfter(call: Call, flag: string): string | undefined {
  const index = call.indexOf(flag);
  return index === -1 ? undefined : call[index + 1];
}

test("setup: Claude Code roles start with their model and effort", async () => {
  // Arrange
  const herdr = fakeHerdr();

  // Act
  await startAll(conductorFor(herdr, "claude"));

  // Assert
  const starts = callsOf(herdr.calls, "agent", "start");
  assert.deepEqual(
    starts.map((call) => ({
      model: valueAfter(call, "--model"),
      effort: valueAfter(call, "--effort"),
    })),
    ALL_ROLES.map((role) => ROLE_MODELS[role]),
  );
});

test("setup: OpenCode roles run standalone, with their model in their tab's config", async () => {
  // Arrange
  const herdr = fakeHerdr();
  const inherited = { CLAUDE_CONFIG_DIR: "/home/me/.claude-other" };

  // Act
  await startAll(conductorFor(herdr, "opencode", inherited));

  // Assert
  const opened = [
    ...callsOf(herdr.calls, "workspace", "create"),
    ...callsOf(herdr.calls, "tab", "create"),
  ];
  const configs = opened.map((call) =>
    Object.fromEntries(envOf(call).map((pair) => pair.split(/=(.*)/).slice(0, 2))),
  );
  assert.deepEqual(
    configs.map((env) => JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}").model),
    ALL_ROLES.map((role) => opencodeModel(ROLE_MODELS[role])),
  );
  assert.deepEqual(
    configs.map((env) => env.CLAUDE_CONFIG_DIR),
    ALL_ROLES.map(() => inherited.CLAUDE_CONFIG_DIR),
  );
  assert.deepEqual(
    callsOf(herdr.calls, "agent", "start").filter((call) => !call.includes("--standalone")),
    [],
  );
});

test("workspaceLabel: names the repository, then the slug", () => {
  // Arrange
  const runs = [
    { workDir: "/home/me/.agents/work/paxis-zero", slug: "issue-197" },
    { workDir: "/home/me/.agents/work/ai", slug: "OC-12" },
  ];

  // Act
  const labels = runs.map(({ workDir, slug }) => workspaceLabel(workDir, slug));

  // Assert
  assert.deepEqual(labels, ["paxis-zero | issue-197", "ai | OC-12"]);
});

test("setup: opens the workspace under the run's label and reuses one that has it", async () => {
  // Arrange
  const fresh = fakeHerdr();
  const existing = fakeHerdr();
  const label = workspaceLabel("/w", "OC-1");
  existing.deps.herdr = withWorkspace(existing.deps.herdr, { label, workspace_id: "w5" });

  // Act
  await startAll(conductorFor(fresh));
  await startAll(conductorFor(existing));

  // Assert
  assert.deepEqual(
    callsOf(fresh.calls, "workspace", "create").map((call) => valueAfter(call, "--label")),
    [label],
  );
  assert.deepEqual(callsOf(existing.calls, "workspace", "create"), []);
  assert.deepEqual(
    callsOf(existing.calls, "tab", "create").map((call) => valueAfter(call, "--workspace")),
    ALL_ROLES.map(() => "w5"),
  );
});

/** A herdr whose workspace list also holds `workspace`; every other call goes to `herdr`. */
function withWorkspace(
  herdr: Deps["herdr"],
  workspace: { label: string; workspace_id: string },
): Deps["herdr"] {
  return async function listing<T>(args: string[]): Promise<T> {
    const response = await herdr<T>(args);
    const [group, verb] = args;
    return (group === "workspace" && verb === "list" ? { workspaces: [workspace] } : response) as T;
  };
}

test("runPipeline: a lead that splits the work ends the run at plan, ready for sub-issues", async () => {
  // Arrange
  const { conductor, steps } = scriptedConductor({
    [STAGES.plan.role]: [`${STAGES.plan.split} issue-200 to issue-203 filed`],
  });

  // Act
  const outcome = await runPipeline(OPTIONS, conductor);

  // Assert
  assert.deepEqual(outcome, {
    status: "split",
    phase: "plan",
    verdict: STAGES.plan.split,
    reason: "issue-200 to issue-203 filed",
  });
  assert.deepEqual(steps, [stepOf("investigate"), stepOf("plan")]);
});

test("roleBrief: only a role that can split names the sub-issues file, and a lane is told about its worktree", () => {
  // Arrange
  const done = (role: Role) => `/w/OC-9/swarm/${role}.done`;
  const subtasksFile = (role: Role) => join(dirname(done(role)), SUBTASKS_FILE);

  // Act
  const naming = ALL_ROLES.filter((role) =>
    roleBrief(role, "OC-9", done(role)).includes(subtasksFile(role)),
  );
  const laneDiffers = ALL_ROLES.filter(
    (role) => roleBrief(role, "OC-9", done(role), true) !== roleBrief(role, "OC-9", done(role)),
  );

  // Assert
  assert.deepEqual(
    naming,
    ALL_ROLES.filter((role) => "SPLIT" in ROLES[role].verdicts),
  );
  assert.deepEqual(laneDiffers, ALL_ROLES);
});

test("step: the run's lead plans a sub-issue with that sub-issue's brief and verdict file", async () => {
  // Arrange
  const subDone = "/w/issue-200/swarm/lead.done";
  const herdr = fakeHerdr({ onWait: [(files) => files.set(subDone, "DONE plan approved")] });

  // Act
  const result = await conductorFor(herdr).step("lead", "/plan issue-200", "issue-200");

  // Assert
  assert.deepEqual(result, { verdict: "DONE", reason: "plan approved" });
  assert.deepEqual(promptsTo(herdr.calls, agentName("OC-1", "lead")).slice(1), [
    roleBrief("lead", "issue-200", subDone),
    "/plan issue-200",
  ]);
});

test("a lane opens its tabs in the parent's workspace, in its worktree, named after role and slug", async () => {
  // Arrange
  const herdr = fakeHerdr();
  const parentLabel = workspaceLabel("/w", "issue-197");
  herdr.deps.herdr = withWorkspace(herdr.deps.herdr, { label: parentLabel, workspace_id: "w7" });
  const lane = createHerdrConductor(
    {
      slug: "issue-200",
      repo: "/work/paxis-zero.swarm/issue-200",
      workDir: "/w",
      kind: "claude",
      parent: "issue-197",
    },
    herdr.deps,
  );

  // Act
  await lane.ensure("dev");

  // Assert
  const [tab] = callsOf(herdr.calls, "tab", "create");
  assert.deepEqual(callsOf(herdr.calls, "workspace", "create"), []);
  assert.equal(valueAfter(tab ?? [], "--workspace"), "w7");
  assert.equal(valueAfter(tab ?? [], "--cwd"), "/work/paxis-zero.swarm/issue-200");
  assert.ok(valueAfter(tab ?? [], "--label")?.includes("dev"));
  assert.ok(valueAfter(tab ?? [], "--label")?.includes("issue-200"));
  assert.deepEqual(
    callsOf(herdr.calls, "agent", "start").map(([, , name]) => name),
    [agentName("issue-200", "dev")],
  );
});

test("splitSummary: one line per sub-issue with its branch, its next step, or why it stopped", () => {
  // Arrange
  const subtasks = [
    { slug: "issue-200", after: [] },
    { slug: "issue-201", after: ["issue-200"] },
    { slug: "issue-202", after: ["issue-201"] },
  ];
  const outcomes = new Map<string, Outcome>([
    ["issue-200", { status: "ready", phase: "publish" }],
    [
      "issue-201",
      { status: "blocked", phase: "verify", verdict: "BLOCKED", reason: "no dev server" },
    ],
    [
      "issue-202",
      { status: "stopped", phase: "implement", verdict: "SKIPPED", reason: "needs issue-201" },
    ],
  ]);
  const published = new Map([["issue-200", "swarm/issue-200"]]);

  // Act
  const lines = splitSummary(subtasks, { outcomes, published });

  // Assert
  assert.equal(lines.length, subtasks.length);
  assert.deepEqual(
    lines.filter((line, index) => !line.startsWith(subtasks[index]?.slug ?? "?")),
    [],
  );
  assert.ok(lines[0]?.includes("swarm/issue-200"));
  assert.ok(lines[1]?.includes("no dev server") && lines[1]?.includes("--from verify"));
  assert.ok(lines[2]?.includes("needs issue-201"));
});

/** A phase's record: its stage's passing verdict (or `verdict`), written at `at`. */
function passed(phase: (typeof LANE_PHASES)[number], at: number, verdict?: string): PhaseRecord {
  return { verdict: verdict ?? STAGES[phase].pass, at };
}

test("resumePhase: a lane picks up at its first unpassed phase, or at implement when findings wait for a fix", () => {
  // Arrange
  const cases: Partial<Record<(typeof LANE_PHASES)[number], PhaseRecord>>[] = [
    {},
    { implement: passed("implement", 1) },
    { implement: passed("implement", 1), verify: passed("verify", 2) },
    {
      implement: passed("implement", 1),
      verify: passed("verify", 2),
      inspect: passed("inspect", 3),
    },
    { implement: passed("implement", 3), verify: passed("verify", 2) },
    { implement: passed("implement", 1), verify: passed("verify", 2, STAGES.verify.retry) },
    { implement: passed("implement", 3), verify: passed("verify", 2, STAGES.verify.retry) },
    {
      implement: passed("implement", 1),
      verify: passed("verify", 2),
      inspect: passed("inspect", 3, STAGES.inspect.retry),
    },
    { implement: passed("implement", 1), verify: passed("verify", 2, "BLOCKED") },
    { verify: passed("verify", 2), inspect: passed("inspect", 3) },
  ];

  // Act
  const phases = cases.map((records) => resumePhase(records, LANE_PHASES));

  // Assert
  assert.deepEqual(phases, [
    "implement",
    "verify",
    "inspect",
    "publish",
    "verify",
    "implement",
    "verify",
    "implement",
    "verify",
    "implement",
  ]);
});

test("phaseRecords: reads each phase's last verdict and when its role wrote it", async () => {
  // Arrange
  const written = new Map([
    ["/w/issue-200/swarm/dev.done", { text: "DONE 3 units", at: 10 }],
    ["/w/issue-200/swarm/verifier.done", { text: "FAIL V2", at: 20 }],
  ]);
  const files: Deps["files"] = {
    async read(file) {
      return written.get(file)?.text ?? null;
    },
    async modified(file) {
      return written.get(file)?.at ?? null;
    },
    async write() {},
    async remove() {},
    async mkdir() {},
  };

  // Act
  const records = await phaseRecords(files, "/w", "issue-200", LANE_PHASES);

  // Assert
  assert.deepEqual(records, {
    implement: { verdict: "DONE", at: 10 },
    verify: { verdict: "FAIL", at: 20 },
  });
});

test("step: a role still on the same command from the last run is waited for, not sent it again", async () => {
  // Arrange
  const name = agentName("OC-1", "dev");
  const herdr = fakeHerdr({
    agents: [{ name }],
    onWait: [(files) => files.set(`${DONE_DIR}/dev.done`, "DONE finished after the restart")],
  });
  herdr.files.set(`${DONE_DIR}/dev.sent`, "/implement OC-1");

  // Act
  const result = await conductorFor(herdr).step("dev", "/implement OC-1");

  // Assert
  assert.deepEqual(result, { verdict: "DONE", reason: "finished after the restart" });
  assert.deepEqual(promptsTo(herdr.calls, name), []);
});

test("step: a role is sent the command when it was on another one, just started, or already finished", async () => {
  // Arrange
  const name = agentName("OC-1", "dev");
  const verdictLater = (files: Map<string, string>) => files.set(`${DONE_DIR}/dev.done`, "DONE");
  const otherCommand = fakeHerdr({ agents: [{ name }], onWait: [verdictLater] });
  otherCommand.files.set(`${DONE_DIR}/dev.sent`, "/implement OC-0");
  const justStarted = fakeHerdr({ onWait: [verdictLater] });
  justStarted.files.set(`${DONE_DIR}/dev.sent`, "/implement OC-1");
  const finished = fakeHerdr({ agents: [{ name }], onWait: [verdictLater] });
  finished.files.set(`${DONE_DIR}/dev.sent`, "/implement OC-1");
  finished.files.set(`${DONE_DIR}/dev.done`, "DONE from before");

  // Act
  await Promise.all(
    [otherCommand, justStarted, finished].map((herdr) =>
      conductorFor(herdr).step("dev", "/implement OC-1"),
    ),
  );

  // Assert
  assert.deepEqual(
    [otherCommand, justStarted, finished].map((herdr) => promptsTo(herdr.calls, name).at(-1)),
    ["/implement OC-1", "/implement OC-1", "/implement OC-1"],
  );
});

test("step: records the command it sends, so a rerun can tell the role is still on it", async () => {
  // Arrange
  const herdr = fakeHerdr({
    onWait: [(files) => files.set(`${DONE_DIR}/reviewer.done`, "CLEAN")],
  });

  // Act
  await conductorFor(herdr).step("reviewer", "/inspect");

  // Assert
  assert.equal(herdr.files.get(`${DONE_DIR}/reviewer.sent`), "/inspect");
});
