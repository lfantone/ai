import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
  LANE_RECORDS,
  type LaneRecords,
  type PhaseRecord,
  phaseRecords,
  resumePhase,
  createLanes,
  checkAgents,
  PUBLISH_VERDICTS,
  workingTree,
  checksPassedSinceFix,
  defaultAgent,
  findAgentDefinition,
  findClashes,
  readRule,
  agentProblems,
  commandMessage,
  finish,
  PUBLISHED,
  publishChange,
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
  parallel: 3,
  publish: false,
  agents: {},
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
  const settled: [Role, string][] = [];
  const conductor: Conductor = {
    async step(role, command) {
      steps.push([role, command]);
      const line = queues.get(role)?.shift() ?? passOf(role);
      return parseVerdict(line) as Verdict;
    },
    async settle(role, line) {
      settled.push([role, line]);
    },
    log() {},
  };
  return { conductor, steps, settled };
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
    stepOf("verify"),
  ]);
});

test("runPipeline: review nits go to the developer and the reviewer looks again", async () => {
  // Arrange
  const { inspect } = STAGES;
  const { conductor, steps } = scriptedConductor({
    [inspect.role]: [`${inspect.polish} two test nits`, inspect.pass],
  });

  // Act
  const outcome = await runPipeline({ ...OPTIONS, from: "inspect" }, conductor);

  // Assert
  assert.equal(outcome.status, "ready");
  assert.deepEqual(steps, [
    stepOf("inspect"),
    stepOf("implement"),
    stepOf("inspect"),
    stepOf("verify"),
  ]);
});

test("runPipeline: nits still open after the last round do not block the change", async () => {
  // Arrange
  const { inspect } = STAGES;
  const { conductor, steps, settled } = scriptedConductor({
    [inspect.role]: [`${inspect.polish} two nits`, `${inspect.polish} one nit left`],
  });

  // Act
  const outcome = await runPipeline({ ...OPTIONS, from: "inspect", rounds: 2 }, conductor);

  // Assert
  assert.equal(outcome.status, "ready");
  assert.deepEqual(steps, [
    stepOf("inspect"),
    stepOf("implement"),
    stepOf("inspect"),
    stepOf("verify"),
  ]);
  assert.deepEqual(
    settled.map(([role, line]) => [role, parseVerdict(line)?.verdict]),
    [[inspect.role, inspect.pass]],
  );
});

test("runPipeline: a review fix is verified again, within --rounds cycles of one check undoing the other", async () => {
  // Arrange
  const { verify, inspect } = STAGES;
  const settles = scriptedConductor({
    [inspect.role]: [`${inspect.retry} must-fix`, inspect.pass],
  });
  const oneEach = scriptedConductor({
    [verify.role]: [`${verify.retry} V1`, verify.pass],
    [inspect.role]: [`${inspect.retry} must-fix`, inspect.pass],
  });
  const pingPong = scriptedConductor({
    [verify.role]: [`${verify.retry} V1`, verify.pass, `${verify.retry} V2`, verify.pass],
    [inspect.role]: [`${inspect.retry} must-fix`, inspect.pass],
  });

  // Act
  const settled = await runPipeline({ ...OPTIONS, from: "inspect" }, settles.conductor);
  const fixedOnce = await runPipeline({ ...OPTIONS, from: "verify", rounds: 2 }, oneEach.conductor);
  const exhausted = await runPipeline(
    { ...OPTIONS, from: "verify", rounds: 2 },
    pingPong.conductor,
  );

  // Assert
  assert.equal(settled.status, "ready");
  assert.deepEqual(settles.steps.at(-1), stepOf("verify"));
  assert.equal(fixedOnce.status, "ready");
  assert.deepEqual(oneEach.steps.at(-1), stepOf("verify"));
  assert.equal(exhausted.status, "exhausted");
  assert.equal(exhausted.phase, "inspect");
});

test("runPipeline: verify runs once, after every review round", async () => {
  // Arrange
  const { inspect } = STAGES;
  const { conductor, steps } = scriptedConductor({
    [inspect.role]: [`${inspect.retry} must-fix`, `${inspect.polish} a nit`, inspect.pass],
  });

  // Act
  const outcome = await runPipeline({ ...OPTIONS, from: "implement" }, conductor);

  // Assert
  assert.equal(outcome.status, "ready");
  assert.deepEqual(steps, [
    stepOf("implement"),
    stepOf("inspect"),
    stepOf("implement"),
    stepOf("inspect"),
    stepOf("implement"),
    stepOf("inspect"),
    stepOf("verify"),
  ]);
});

test("runPipeline: a review that never settles ends the run without verifying", async () => {
  // Arrange
  const { inspect } = STAGES;
  const { conductor, steps } = scriptedConductor({
    [inspect.role]: [`${inspect.retry} one`, `${inspect.retry} two`],
  });

  // Act
  const outcome = await runPipeline({ ...OPTIONS, from: "implement", rounds: 2 }, conductor);

  // Assert
  assert.deepEqual([outcome.status, outcome.phase], ["exhausted", "inspect"]);
  assert.ok(!steps.some(([role]) => role === STAGES.verify.role));
});

test("runPipeline: a must-fix found in a verify fix is fixed and verified again", async () => {
  // Arrange
  const { verify, inspect } = STAGES;
  const { conductor, steps } = scriptedConductor({
    [inspect.role]: [inspect.pass, `${inspect.retry} must-fix`, inspect.pass],
    [verify.role]: [`${verify.retry} V1`, verify.pass, verify.pass],
  });

  // Act
  const outcome = await runPipeline({ ...OPTIONS, from: "inspect" }, conductor);

  // Assert
  assert.equal(outcome.status, "ready");
  assert.deepEqual(steps.slice(-4), [
    stepOf("inspect"),
    stepOf("implement"),
    stepOf("inspect"),
    stepOf("verify"),
  ]);
});

test("runPipeline: nits left after a must-fix in a verify fix are fixed, since verify is owed anyway", async () => {
  // Arrange
  const { verify, inspect } = STAGES;
  const { conductor, steps, settled } = scriptedConductor({
    [inspect.role]: [inspect.pass, `${inspect.retry} a`, `${inspect.polish} b`, inspect.pass],
    [verify.role]: [`${verify.retry} V1`, verify.pass, verify.pass],
  });

  // Act
  const outcome = await runPipeline({ ...OPTIONS, from: "inspect" }, conductor);

  // Assert
  assert.equal(outcome.status, "ready");
  assert.deepEqual(settled, []);
  assert.deepEqual(steps.slice(-6), [
    stepOf("inspect"),
    stepOf("implement"),
    stepOf("inspect"),
    stepOf("implement"),
    stepOf("inspect"),
    stepOf("verify"),
  ]);
});

test("runPipeline: nits found in a verify fix are accepted, since fixing them would cost another verify", async () => {
  // Arrange — review passes, a verify fix undoes it, then review finds only nits, rounds to spare.
  const { verify, inspect } = STAGES;
  const { conductor, steps, settled } = scriptedConductor({
    [inspect.role]: [inspect.pass, `${inspect.polish} rename a variable`],
    [verify.role]: [`${verify.retry} V1`, verify.pass],
  });

  // Act
  const outcome = await runPipeline({ ...OPTIONS, from: "inspect" }, conductor);

  // Assert
  assert.equal(outcome.status, "ready");
  assert.deepEqual(steps, [
    stepOf("inspect"),
    stepOf("verify"),
    stepOf("implement"),
    stepOf("verify"),
    stepOf("inspect"),
  ]);
  assert.equal(settled.length, 1);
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
    "/inspect",
    "/verify env https://staging.example.com logout",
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
      verify: null,
      models: ROLE_MODELS,
      parallel: 3,
      publish: false,
      agents: {},
    },
    {
      slug: "logout",
      ticket: "add a logout button",
      kind: "claude",
      from: "investigate",
      rounds: 2,
      verify: null,
      models: ROLE_MODELS,
      parallel: 3,
      publish: false,
      agents: {},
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
      publish: false,
      agents: {},
    },
  ]);
});

test("commandFor: without a target, verify is sent only the slug, so the plan's target applies", () => {
  // Arrange
  const options = parseArgs(["logout"]);

  // Act
  const command = commandFor("verify", options);

  // Assert
  assert.equal(command, "/verify logout");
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
 * thrown by the first `agent start` calls, in order. `onPrompt` sees each prompt's text and the
 * files before herdr takes it, and may throw to refuse it. `agent get` answers `status`; `tree`
 * answers `trees` in turn, then keeps the last. A role
 * waiting for a verdict that never comes fails the test after `CALL_LIMIT` calls instead of hanging.
 */
const CALL_LIMIT = 300;

/** The git tree the fake checkout is at. */
const TREE = "tree-1";

function fakeHerdr({
  onWait = [],
  agents = [],
  startErrors = [],
  onPrompt = () => {},
  status = "idle",
  trees = [TREE],
}: {
  onWait?: ((files: Map<string, string>) => void)[];
  agents?: { name: string }[];
  startErrors?: HerdrError[];
  onPrompt?: (text: string, files: Map<string, string>) => void;
  status?: string;
  trees?: string[];
} = {}) {
  const calls: Call[] = [];
  const treeQueue = [...trees];
  const started: { name: string }[] = [];
  const workspaces: { label: string; workspace_id: string }[] = [];
  const waits = [...onWait];
  const errors = [...startErrors];
  const files = new Map<string, string>();

  async function herdr<T>(args: string[]): Promise<T> {
    calls.push(args);
    if (calls.length > CALL_LIMIT) throw new Error(`more than ${CALL_LIMIT} herdr calls: a loop`);
    const [group, verb] = args;
    if (group === "agent" && verb === "start" && errors.length) throw errors.shift();
    if (group === "agent" && verb === "start") started.push({ name: args[2] as string });
    if (group === "agent" && verb === "wait") waits.shift()?.(files);
    if (group === "agent" && verb === "prompt") onPrompt(args[3] as string, files);
    if (group === "workspace" && verb === "create")
      workspaces.push({ label: valueAfter(args, "--label") ?? "", workspace_id: "w9" });
    return respond(group, verb) as T;
  }

  function respond(group: string, verb: string): unknown {
    if (group === "agent" && verb === "get") return { agent: { agent_status: status } };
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
    async tree() {
      return treeQueue.length > 1 ? (treeQueue.shift() ?? TREE) : (treeQueue[0] ?? TREE);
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

/** The settings a role's start passes with `--settings`, parsed. */
function settingsOf(call: Call | undefined): {
  agent?: string;
  permissions?: { allow?: string[] };
} {
  return JSON.parse(valueAfter(call ?? [], "--settings") ?? "{}");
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
  const lines = splitSummary(subtasks, { outcomes, published }, { ...OPTIONS, slug: "issue-197" });

  // Assert
  assert.equal(lines.length, subtasks.length);
  assert.deepEqual(
    lines.filter((line, index) => !line.startsWith(subtasks[index]?.slug ?? "?")),
    [],
  );
  assert.ok(lines[0]?.includes("swarm/issue-200"));
  assert.ok(lines[1]?.includes("no dev server"));
  assert.ok(lines[1]?.includes("swarm issue-197 --from implement"));
  assert.ok(lines[2]?.includes("needs issue-201"));
});

/** A record with `verdict` written at `at`. */
function at(verdict: string, time: number, command?: string): PhaseRecord {
  return command === undefined ? { verdict, at: time } : { verdict, at: time, command };
}

const VERIFY = "/verify local issue-200";

test("resumePhase: a lane resumes where the pipeline left it, in the pipeline's own order", () => {
  // Arrange
  const { implement, verify, inspect } = STAGES;
  const cases: [string, LaneRecords][] = [
    ["nothing yet", {}],
    ["implement stopped", { implement: at("STOPPED", 1) }],
    ["implemented", { implement: at(implement.pass, 1) }],
    ["verify failed", { implement: at(implement.pass, 1), verify: at(verify.retry!, 2) }],
    ["verify fixed", { implement: at(implement.pass, 3), verify: at(verify.retry!, 2) }],
    ["verify blocked", { implement: at(implement.pass, 1), verify: at("BLOCKED", 2) }],
    [
      "reviewed, then verify blocked",
      {
        implement: at(implement.pass, 1),
        inspect: at(inspect.pass, 2),
        verify: at("BLOCKED", 3),
      },
    ],
    [
      "reviewed, then a verify failure fixed",
      {
        implement: at(implement.pass, 4),
        inspect: at(inspect.pass, 2),
        verify: at(verify.retry!, 3),
      },
    ],
    [
      "reviewed, a verify failure fixed, verify under way",
      { implement: at(implement.pass, 4), inspect: at(inspect.pass, 2) },
    ],
    [
      "a verify failure, then a new plan implemented",
      {
        inspect: at(inspect.pass, 2),
        verify: at(verify.retry!, 3),
        plan: at("DONE", 4),
        implement: at(implement.pass, 5),
      },
    ],
    [
      "a clean review, then a new plan implemented",
      { inspect: at(inspect.pass, 2), plan: at("DONE", 4), implement: at(implement.pass, 5) },
    ],
    [
      "a verify failure, then review findings fixed",
      {
        implement: at(implement.pass, 5),
        verify: at(verify.retry!, 2),
        inspect: at(inspect.retry!, 4),
      },
    ],
    [
      "review findings fixed, never verified",
      { implement: at(implement.pass, 4), inspect: at(inspect.retry!, 2) },
    ],
    ["verified", { implement: at(implement.pass, 1), verify: at(verify.pass, 2) }],
    [
      "review findings",
      {
        implement: at(implement.pass, 1),
        verify: at(verify.pass, 2),
        inspect: at(inspect.retry!, 3),
      },
    ],
    [
      "review findings fixed",
      {
        implement: at(implement.pass, 4),
        verify: at(verify.pass, 2),
        inspect: at(inspect.retry!, 3),
      },
    ],
    [
      "clean after a review fix",
      {
        implement: at(implement.pass, 4),
        verify: at(verify.pass, 2),
        inspect: at(inspect.pass, 5),
      },
    ],
    [
      "review nits",
      {
        implement: at(implement.pass, 1),
        verify: at(verify.pass, 2),
        inspect: at(inspect.polish!, 3),
      },
    ],
    [
      "review nits fixed",
      {
        implement: at(implement.pass, 4),
        verify: at(verify.pass, 2),
        inspect: at(inspect.polish!, 3),
      },
    ],
    [
      "verified again after a review fix",
      {
        implement: at(implement.pass, 4),
        verify: at(verify.pass, 6),
        inspect: at(inspect.pass, 5),
      },
    ],
    [
      "findings again after a review fix",
      {
        implement: at(implement.pass, 4),
        verify: at(verify.pass, 2),
        inspect: at(inspect.retry!, 5),
      },
    ],
    [
      "clean",
      {
        implement: at(implement.pass, 1),
        verify: at(verify.pass, 2),
        inspect: at(inspect.pass, 3),
      },
    ],
    [
      "implemented again after a clean review",
      {
        implement: at(implement.pass, 4),
        verify: at(verify.pass, 2),
        inspect: at(inspect.pass, 3),
      },
    ],
    [
      "plan approved again",
      {
        plan: at("DONE", 9),
        implement: at(implement.pass, 1),
        verify: at(verify.pass, 2),
        inspect: at(inspect.pass, 3),
      },
    ],
    [
      "verified against another target",
      {
        implement: at(implement.pass, 1),
        verify: at(verify.pass, 2, "/verify staging issue-200"),
        inspect: at(inspect.pass, 3),
      },
    ],
  ];

  // Act
  const phases = cases.map(([name, records]) => [name, resumePhase(records, VERIFY)]);

  // Assert
  assert.deepEqual(phases, [
    ["nothing yet", "implement"],
    ["implement stopped", "implement"],
    ["implemented", "inspect"],
    ["verify failed", "implement"],
    ["verify fixed", "inspect"],
    ["verify blocked", "inspect"],
    ["reviewed, then verify blocked", "verify"],
    ["reviewed, then a verify failure fixed", "verify"],
    ["reviewed, a verify failure fixed, verify under way", "verify"],
    ["a verify failure, then a new plan implemented", "inspect"],
    ["a clean review, then a new plan implemented", "inspect"],
    ["a verify failure, then review findings fixed", "inspect"],
    ["review findings fixed, never verified", "inspect"],
    ["verified", "inspect"],
    ["review findings", "implement"],
    ["review findings fixed", "inspect"],
    ["clean after a review fix", "verify"],
    ["review nits", "implement"],
    ["review nits fixed", "inspect"],
    ["verified again after a review fix", "publish"],
    ["findings again after a review fix", "implement"],
    ["clean", "publish"],
    ["implemented again after a clean review", "inspect"],
    ["plan approved again", "implement"],
    ["verified against another target", "verify"],
  ]);
});

test("phaseRecords: reads each phase's last verdict, when its role wrote it, and its command", async () => {
  // Arrange
  const written = new Map([
    ["/w/issue-200/swarm/lead.done", { text: "DONE plan approved", at: 5 }],
    ["/w/issue-200/swarm/dev.done", { text: "DONE 3 units", at: 10 }],
    ["/w/issue-200/swarm/verifier.done", { text: "FAIL V2", at: 20 }],
    ["/w/issue-200/swarm/verifier.sent", { text: VERIFY, at: 15 }],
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
  const records = await phaseRecords(files, "/w", "issue-200", LANE_RECORDS);

  // Assert
  assert.deepEqual(records, {
    plan: { verdict: "DONE", at: 5 },
    implement: { verdict: "DONE", at: 10 },
    verify: { verdict: "FAIL", at: 20, command: VERIFY },
  });
});

/** A herdr whose `dev` agent from the last run is still on `/implement OC-1`, in `status`. */
function devStillOn(status: string, onWait: ((files: Map<string, string>) => void)[] = []) {
  const herdr = fakeHerdr({ agents: [{ name: agentName("OC-1", "dev") }], status, onWait });
  herdr.files.set(`${DONE_DIR}/dev.sent`, "/implement OC-1");
  return herdr;
}

/** Writes the dev's verdict. */
function devDone(files: Map<string, string>): void {
  files.set(`${DONE_DIR}/dev.done`, "DONE finished");
}

test("step: a role busy with the same command from the last run is waited for, not sent it again", async () => {
  // Arrange
  const working = devStillOn("working", [devDone]);
  const blocked = devStillOn("blocked", [devDone]);

  // Act
  const results = await Promise.all(
    [working, blocked].map((herdr) => conductorFor(herdr).step("dev", "/implement OC-1")),
  );

  // Assert
  assert.deepEqual(
    results.map(({ verdict }) => verdict),
    ["DONE", "DONE"],
  );
  assert.deepEqual(
    [working, blocked].map((herdr) => promptsTo(herdr.calls, agentName("OC-1", "dev"))),
    [[], []],
  );
});

test("step: a role is sent the command unless it is busy with it from the last run", async () => {
  // Arrange
  const name = agentName("OC-1", "dev");
  const idle = devStillOn("idle", [devDone]);
  const otherCommand = devStillOn("working", [devDone]);
  otherCommand.files.set(`${DONE_DIR}/dev.sent`, "/implement OC-0");
  const finished = devStillOn("working", [devDone]);
  finished.files.set(`${DONE_DIR}/dev.done`, "DONE from before");
  const notRunning = fakeHerdr({ status: "working", onWait: [devDone] });
  notRunning.files.set(`${DONE_DIR}/dev.sent`, "/implement OC-1");

  // Act
  await Promise.all(
    [idle, otherCommand, finished, notRunning].map((herdr) =>
      conductorFor(herdr).step("dev", "/implement OC-1"),
    ),
  );

  // Assert
  assert.deepEqual(
    [idle, otherCommand, finished, notRunning].map((herdr) => promptsTo(herdr.calls, name).at(-1)),
    ["/implement OC-1", "/implement OC-1", "/implement OC-1", "/implement OC-1"],
  );
});

test("step: only the run's first command can find a role still on the last run's", async () => {
  // Arrange
  const verifier = agentName("OC-1", "verifier");
  const herdr = fakeHerdr({
    agents: [{ name: verifier }],
    status: "working",
    onWait: [devDone, (files) => files.set(`${DONE_DIR}/verifier.done`, "PASS")],
  });
  herdr.files.set(`${DONE_DIR}/verifier.sent`, "/verify local OC-1");
  const conductor = conductorFor(herdr);

  // Act
  await conductor.step("dev", "/implement OC-1");
  await conductor.step("verifier", "/verify local OC-1");

  // Assert
  assert.equal(promptsTo(herdr.calls, verifier).at(-1), "/verify local OC-1");
});

test("step: an agent this run started is sent its command, whatever its files say", async () => {
  // Arrange
  const herdr = fakeHerdr({ status: "working", onWait: [devDone] });
  herdr.files.set(`${DONE_DIR}/dev.sent`, "/implement OC-1");
  const conductor = conductorFor(herdr);

  // Act
  await conductor.ensure("dev");
  await conductor.step("dev", "/implement OC-1");

  // Assert
  assert.equal(promptsTo(herdr.calls, agentName("OC-1", "dev")).at(-1), "/implement OC-1");
});

test("step: the command is recorded only once the agent took it up, and the old record goes first", async () => {
  // Arrange
  const seen: (string | undefined)[] = [];
  const herdr = fakeHerdr({
    onPrompt: (text, files) => {
      if (text === "/inspect") seen.push(files.get(`${DONE_DIR}/reviewer.sent`));
    },
    onWait: [
      (files) => {
        seen.push(files.get(`${DONE_DIR}/reviewer.sent`));
        files.set(`${DONE_DIR}/reviewer.done`, "CLEAN");
      },
    ],
  });
  herdr.files.set(`${DONE_DIR}/reviewer.sent`, "/inspect");

  // Act
  await conductorFor(herdr).step("reviewer", "/inspect");

  // Assert
  assert.deepEqual(seen, [undefined, "/inspect"]);
});

test("step: a command refused at an approval prompt is sent again once the prompt is answered", async () => {
  // Arrange
  const refusals = [new HerdrError("agent_blocked", "agent is blocked")];
  const herdr = fakeHerdr({
    onPrompt: (text) => {
      if (text === "/implement OC-1" && refusals.length) throw refusals.shift();
    },
    onWait: [() => {}, devDone],
  });

  // Act
  const result = await conductorFor(herdr).step("dev", "/implement OC-1");

  // Assert
  assert.equal(result.verdict, "DONE");
  assert.equal(
    promptsTo(herdr.calls, agentName("OC-1", "dev")).filter((text) => text === "/implement OC-1")
      .length,
    2,
  );
  assert.equal(callsOf(herdr.calls, "notification", "show").length, 1);
  assert.equal(herdr.files.get(`${DONE_DIR}/dev.sent`), "/implement OC-1");
});

/**
 * Files with times: each write is later than the one before. `seed` sets files written earlier, as
 * `[path, text, time]`.
 */
function timedFiles(seed: [string, string, number][] = []) {
  const store = new Map(seed.map(([path, text, time]) => [path, { text, at: time }]));
  const clock = { now: 100 };
  const files: Deps["files"] = {
    async read(file) {
      return store.get(file)?.text ?? null;
    },
    async modified(file) {
      return store.get(file)?.at ?? null;
    },
    async write(file, text) {
      clock.now += 1;
      store.set(file, { text, at: clock.now });
    },
    async remove(file) {
      store.delete(file);
    },
    async mkdir() {},
  };
  return { files, store };
}

/**
 * A fake git for issue-200's lane. `worktree` says whether its worktree exists; `pushed` makes its
 * branch exist, pushed with nothing to push; `upstream: false` then means its remote branch is
 * gone (merged and deleted); `status` is its worktree's
 * `git status --porcelain`. Throws after many calls, so a polling loop fails instead of hanging.
 */
function laneGit({ worktree = true, pushed = false, upstream = pushed, status = "" } = {}) {
  const calls = { count: 0 };
  return async function git(_cwd: string, ...args: string[]): Promise<string> {
    calls.count += 1;
    if (calls.count > CALL_LIMIT) throw new Error("fake git called in a loop");
    const command = args.join(" ");
    if (command === "worktree list --porcelain")
      return ["worktree /repo", ...(worktree ? ["worktree /repo.swarm/issue-200"] : [])].join(
        "\n\n",
      );
    if (command.startsWith("config branch.")) return pushed ? "origin" : "";
    if (command.startsWith("rev-parse --verify")) {
      if (!pushed) throw new Error("no such branch");
      return "abc";
    }
    if (command.includes("@{u}") && !upstream) throw new Error("no upstream");
    if (command.startsWith("rev-parse --abbrev-ref @{u}")) return "origin/swarm/issue-200";
    if (command.startsWith("rev-list --count")) return "0";
    if (command === "status --porcelain --untracked-files=normal") return status;
    if (command === "rev-parse --abbrev-ref HEAD") return "swarm/issue-200";
    return "";
  };
}

const LANE_DIR = "/w/issue-200/swarm";
const LANE_VERIFY = "/verify local issue-200";

/** A lane's verdicts from an earlier run that ended verified and reviewed. */
const FINISHED_LANE: [string, string, number][] = [
  [`${LANE_DIR}/dev.done`, "DONE 3 units", 1],
  [`${LANE_DIR}/verifier.done`, "PASS all", 2],
  [`${LANE_DIR}/verifier.sent`, LANE_VERIFY, 2],
  [`${LANE_DIR}/verifier.tree`, TREE, 2],
  [`${LANE_DIR}/reviewer.done`, "CLEAN", 3],
  [`${LANE_DIR}/reviewer.tree`, TREE, 3],
];

/**
 * The lanes of a run split from `issue-197`, on a fake herdr and git. `worktree` says whether
 * issue-200's worktree exists; `onWait` hooks write verdicts into the timed files.
 */
function laneHarness({
  seed = [],
  worktree = true,
  pushed = false,
  upstream = pushed,
  from = "implement" as Options["from"],
  agents = [] as { name: string }[],
  status = "idle",
  onWait = [] as ((files: Deps["files"]) => Promise<void>)[],
} = {}) {
  const { files, store } = timedFiles(seed);
  const hooks = [...onWait];
  const herdr = fakeHerdr({
    agents,
    status,
    onWait: onWait.map(() => () => void hooks.shift()?.(files)),
  });
  const git = laneGit({ worktree, pushed, upstream });
  const lanes = createLanes({
    options: { ...OPTIONS, slug: "issue-197", from },
    repo: "/repo",
    workDir: "/w",
    env: {},
    umbrella: {
      async step() {
        return { verdict: "DONE", reason: "" };
      },
      log() {},
      async notify() {},
    },
    deps: { ...herdr.deps, files },
    git,
  });
  return { lanes, herdr, store };
}

const SUB = { slug: "issue-200", after: [] };

test("lanes: a lane verified and reviewed in an earlier run asks for /publish from its dev tab, sending nothing", async () => {
  // Arrange
  const { lanes, herdr } = laneHarness({ seed: FINISHED_LANE });

  // Act
  const outcome = await lanes.run(SUB, null);

  // Assert
  assert.equal(outcome.status, "ready");
  assert.deepEqual(
    callsOf(herdr.calls, "agent", "start").map(([, , name]) => name),
    [agentName("issue-200", "dev")],
  );
  assert.deepEqual(callsOf(herdr.calls, "agent", "prompt"), []);
  assert.ok(
    callsOf(herdr.calls, "notification", "show").some((call) =>
      call.join(" ").includes("/publish issue-200"),
    ),
  );
});

test("lanes: a lane starts over at implement when its worktree is gone or the run planned again", async () => {
  // Arrange
  const finish = [
    async (files: Deps["files"]) => files.write(`${LANE_DIR}/dev.done`, "DONE"),
    async (files: Deps["files"]) => files.write(`${LANE_DIR}/reviewer.done`, "CLEAN"),
    async (files: Deps["files"]) => files.write(`${LANE_DIR}/verifier.done`, "PASS"),
  ];
  const noWorktree = laneHarness({ seed: FINISHED_LANE, worktree: false, onWait: finish });
  const replanned = laneHarness({ seed: FINISHED_LANE, from: "plan", onWait: finish });

  // Act
  await Promise.all([noWorktree, replanned].map(({ lanes }) => lanes.run(SUB, null)));

  // Assert
  assert.deepEqual(
    [noWorktree, replanned].map(({ herdr }) =>
      promptsTo(herdr.calls, agentName("issue-200", "dev")).at(-1),
    ),
    ["/implement issue-200", "/implement issue-200"],
  );
});

/**
 * Two lanes reviewed in an earlier run, on a fake herdr whose roles take a moment to pass, with the
 * most verifiers it saw at work at once. `busy` names agents still on the last run's command.
 */
function twoVerifyingLanes({ busy = [] as string[] } = {}) {
  const slugs = ["issue-200", "issue-201"];
  const { files } = timedFiles(
    slugs.flatMap((slug): [string, string, number][] => [
      [`/w/${slug}/swarm/dev.done`, "DONE", 1],
      [`/w/${slug}/swarm/reviewer.done`, "CLEAN", 2],
      [`/w/${slug}/swarm/reviewer.tree`, TREE, 2],
      [`/w/${slug}/swarm/verifier.sent`, `/verify local ${slug}`, 3],
    ]),
  );
  const base = fakeHerdr({ agents: busy.map((name) => ({ name })), status: "working" });
  const atWork = new Set<string>();
  const peak = { verifiers: 0 };
  const logs: string[] = [];

  async function herdr<T>(args: string[]): Promise<T> {
    const [, verb, name = ""] = args;
    const slug = slugs.find((candidate) => name === agentName(candidate, "verifier"));
    if (verb === "wait" && slug && args.length === 3) {
      atWork.add(slug);
      peak.verifiers = Math.max(peak.verifiers, atWork.size);
      await new Promise((resolve) => setTimeout(resolve, 5));
      atWork.delete(slug);
      await files.write(`/w/${slug}/swarm/verifier.done`, "PASS");
    }
    return base.deps.herdr<T>(args);
  }

  const lanes = createLanes({
    options: { ...OPTIONS, slug: "issue-197", from: "implement" },
    repo: "/repo",
    workDir: "/w",
    env: {},
    umbrella: {
      async step() {
        return { verdict: "DONE", reason: "" };
      },
      log(message) {
        logs.push(message);
      },
      async notify() {},
    },
    deps: { ...base.deps, herdr, files },
    async git(_cwd, ...args) {
      if (args.join(" ").startsWith("worktree list"))
        return slugs.map((slug) => `worktree /repo.swarm/${slug}`).join("\n\n");
      return "";
    },
  });
  return { lanes, slugs, peak, logs, calls: base.calls };
}

test("lanes: verify one at a time, since they share a browser", async () => {
  // Arrange
  const { lanes, slugs, peak, logs } = twoVerifyingLanes();

  // Act
  const outcomes = await Promise.all(slugs.map((slug) => lanes.run({ slug, after: [] }, null)));

  // Assert
  assert.deepEqual(
    outcomes.map(({ status }) => status),
    ["ready", "ready"],
  );
  assert.equal(peak.verifiers, 1);
  assert.ok(logs.some((line) => line.includes("issue-201") && line.includes("issue-200")));
});

test("lanes: a verifier still busy from the last run is not sent its command again, and the next lane waits for it", async () => {
  // Arrange
  const verifier = agentName("issue-200", "verifier");
  const { lanes, slugs, peak, calls } = twoVerifyingLanes({ busy: [verifier] });

  // Act
  await Promise.all(slugs.map((slug) => lanes.run({ slug, after: [] }, null)));

  // Assert
  assert.deepEqual(promptsTo(calls, verifier), []);
  assert.equal(peak.verifiers, 1);
});

test("lanes: a role a resumed lane starts is sent its command, even with the last run's record", async () => {
  // Arrange
  const { lanes, herdr } = laneHarness({
    seed: [
      [`${LANE_DIR}/dev.done`, "DONE", 1],
      [`${LANE_DIR}/reviewer.done`, "CLEAN", 2],
      [`${LANE_DIR}/reviewer.tree`, TREE, 2],
      [`${LANE_DIR}/verifier.sent`, LANE_VERIFY, 3],
    ],
    status: "working",
    onWait: [async (files) => files.write(`${LANE_DIR}/verifier.done`, "PASS")],
  });

  // Act
  const outcome = await lanes.run(SUB, null);

  // Assert
  assert.equal(outcome.status, "ready");
  assert.equal(promptsTo(herdr.calls, agentName("issue-200", "verifier")).at(-1), LANE_VERIFY);
});

test("lanes: a role of the last run still busy with the lane's command is waited for", async () => {
  // Arrange
  const verifier = agentName("issue-200", "verifier");
  const { lanes, herdr } = laneHarness({
    seed: [
      [`${LANE_DIR}/dev.done`, "DONE", 1],
      [`${LANE_DIR}/reviewer.done`, "CLEAN", 2],
      [`${LANE_DIR}/reviewer.tree`, TREE, 2],
      [`${LANE_DIR}/verifier.sent`, LANE_VERIFY, 3],
    ],
    agents: [{ name: agentName("issue-200", "dev") }, { name: verifier }],
    status: "working",
    onWait: [async (files) => files.write(`${LANE_DIR}/verifier.done`, "PASS")],
  });

  // Act
  const outcome = await lanes.run(SUB, null);

  // Assert
  assert.deepEqual(promptsTo(herdr.calls, verifier), []);
  assert.equal(outcome.status, "ready");
});

test("parseArgs: --publish is off unless given", () => {
  // Arrange
  const argvs = [["OC-1"], ["OC-1", "--publish"]];

  // Act
  const publish = argvs.map((argv) => parseArgs(argv).publish);

  // Assert
  assert.deepEqual(publish, [false, true]);
});

test("publishChange: the developer publishes, and anything but DONE stops at publish", async () => {
  // Arrange
  const done = scriptedConductor({ dev: ["DONE PR #12 opened"] });
  const stopped = scriptedConductor({ dev: ["STOPPED gates red"] });

  // Act
  const outcomes = await Promise.all([
    publishChange(done.conductor, "OC-1"),
    publishChange(stopped.conductor, "OC-1"),
  ]);

  // Assert
  assert.deepEqual(outcomes, [
    { status: "ready", phase: "publish", verdict: PUBLISHED, reason: "PR #12 opened" },
    { status: "stopped", phase: "publish", verdict: "STOPPED", reason: "gates red" },
  ]);
  assert.deepEqual(done.steps, [["dev", "/publish OC-1"]]);
});

test("finish: publishes only a ready change, and only with --publish", async () => {
  // Arrange
  const ready: Outcome = { status: "ready", phase: "publish" };
  const blocked: Outcome = { status: "blocked", phase: "verify", verdict: "BLOCKED" };
  const cases: [Outcome, boolean][] = [
    [ready, false],
    [ready, true],
    [blocked, true],
  ];
  const runs = cases.map(([outcome, publish]) => ({
    outcome,
    publish,
    ...scriptedConductor({ dev: ["DONE PR opened"] }),
  }));

  // Act
  await Promise.all(
    runs.map(({ outcome, publish, conductor }) =>
      finish(outcome, { ...OPTIONS, publish }, conductor),
    ),
  );

  // Assert
  assert.deepEqual(
    runs.map(({ steps }) => steps),
    [[], [["dev", "/publish OC-1"]], []],
  );
});

test("summary: a published change says so, and a stopped publish points at the dev tab", () => {
  // Arrange
  const published: Outcome = {
    status: "ready",
    phase: "publish",
    verdict: PUBLISHED,
    reason: "PR #12",
  };
  const stopped: Outcome = {
    status: "stopped",
    phase: "publish",
    verdict: "STOPPED",
    reason: "red",
  };

  // Act
  const lines = [summary(published, "OC-1"), summary(stopped, "OC-1")];

  // Assert
  assert.ok(lines[0]?.includes("PR #12"));
  assert.ok(lines[1]?.includes("/publish OC-1") && !lines[1]?.includes("--from"));
});

test("lanes: with --publish a finished lane is published from its dev tab", async () => {
  // Arrange
  const { files, store } = timedFiles(FINISHED_LANE);
  const herdr = fakeHerdr({
    onWait: [() => void files.write(`${LANE_DIR}/publish.done`, "DONE PR #40 opened")],
  });
  const lanes = createLanes({
    options: { ...OPTIONS, slug: "issue-197", from: "implement", publish: true },
    repo: "/repo",
    workDir: "/w",
    env: {},
    umbrella: {
      async step() {
        return { verdict: "DONE", reason: "" };
      },
      log() {},
      async notify() {},
    },
    deps: { ...herdr.deps, files },
    git: laneGit({ pushed: true }),
  });

  // Act
  const outcome = await lanes.run(SUB, null);

  // Assert
  assert.equal(outcome.verdict, PUBLISHED);
  assert.equal(promptsTo(herdr.calls, agentName("issue-200", "dev")).at(-1), "/publish issue-200");
  assert.equal(store.get(`${LANE_DIR}/publish.sent`)?.text, "/publish issue-200");
  assert.equal(store.get(`${LANE_DIR}/dev.done`)?.text, "DONE 3 units");
});

test("parseArgs: --agent maps roles to the repository's agents, for Claude Code only", () => {
  // Arrange
  const good = ["OC-1", "--agent", "dev=senior-developer", "--agent", "lead=architect"];
  const bad = [
    ["OC-1", "--agent", "boss=architect"],
    ["OC-1", "--agent", "dev="],
    ["OC-1", "--agent", "dev=../evil"],
    ["OC-1", "--kind", "opencode", "--agent", "dev=senior-developer"],
  ];

  // Act
  const { agents } = parseArgs(good);
  const accepted = bad.filter((argv) => {
    try {
      parseArgs(argv);
      return true;
    } catch {
      return false;
    }
  });

  // Assert
  assert.deepEqual(agents, { dev: "senior-developer", lead: "architect" });
  assert.deepEqual(accepted, []);
});

test("setup: a mapped role starts as its agent; the others turn a default agent off only when one is set", async () => {
  // Arrange
  const withDefault = fakeHerdr();
  const withoutDefault = fakeHerdr();
  const context = {
    slug: "OC-1",
    repo: "/repo",
    workDir: "/w",
    kind: "claude" as const,
    agents: { dev: "senior-developer" },
  };

  // Act
  const conductor = createHerdrConductor(
    { ...context, defaultAgent: "product-owner" },
    withDefault.deps,
  );
  await conductor.ensure("dev");
  await conductor.ensure("verifier");
  await createHerdrConductor(context, withoutDefault.deps).ensure("verifier");

  // Assert
  const [dev, verifier] = callsOf(withDefault.calls, "agent", "start");
  const [plain] = callsOf(withoutDefault.calls, "agent", "start");
  assert.equal(valueAfter(dev ?? [], "--agent"), "senior-developer");
  assert.equal(settingsOf(dev).agent, undefined);
  assert.equal(valueAfter(verifier ?? [], "--agent"), undefined);
  assert.equal(settingsOf(verifier).agent, "");
  assert.equal(plain?.includes("--settings"), false);
});

test("commandMessage: a command the repository also defines points at the catalog's file, with its arguments", () => {
  // Arrange
  const clashes = {
    names: ["verify", "inspect"],
    commandsDir: "/home/me/.claude/commands",
    readable: ["/home/me/.claude/commands"],
  };

  // Act
  const messages = ["/verify local OC-1", "/inspect", "/plan OC-1"].map((command) =>
    commandMessage(command, clashes),
  );

  // Assert
  assert.ok(messages[0]?.includes("/home/me/.claude/commands/verify.md"));
  assert.ok(messages[0]?.includes('"local OC-1"'));
  assert.ok(!messages[0]?.startsWith("/"));
  assert.ok(messages[1]?.includes("/home/me/.claude/commands/inspect.md"));
  assert.equal(messages[2], "/plan OC-1");
  assert.equal(commandMessage("/verify local OC-1", null), "/verify local OC-1");
});

test("step: sends the catalog's file for a clashing command, and records the command itself", async () => {
  // Arrange
  const herdr = fakeHerdr({ onWait: [(files) => files.set(`${DONE_DIR}/verifier.done`, "PASS")] });
  const clashes = { names: ["verify"], commandsDir: "/c/commands", readable: ["/c/commands"] };
  const conductor = createHerdrConductor(
    { slug: "OC-1", repo: "/repo", workDir: "/w", kind: "claude", clashes },
    herdr.deps,
  );

  // Act
  await conductor.step("verifier", "/verify local OC-1");

  // Assert
  assert.equal(
    promptsTo(herdr.calls, agentName("OC-1", "verifier")).at(-1),
    commandMessage("/verify local OC-1", clashes),
  );
  assert.equal(herdr.files.get(`${DONE_DIR}/verifier.sent`), "/verify local OC-1");
});

/** An agent definition with `tools` as its frontmatter tools line, or none when undefined. */
function agentFile(tools?: string): string {
  return [
    "---",
    "name: someone",
    ...(tools === undefined ? [] : [`tools: ${tools}`]),
    "---",
    "Prompt.",
  ].join("\n");
}

test("agentProblems: an agent must allow the tools and subagents its role's command needs", () => {
  // Arrange
  const base = "Read, Write, Edit, Bash, Skill";
  const cases: [Role, string | null][] = [
    ["dev", agentFile()],
    ["verifier", agentFile(`${base}, Agent`)],
    ["verifier", agentFile(`${base}, Agent(Ditto, Explore)`)],
    ["lead", agentFile(`${base}, Agent(expert, ui-ux)`)],
    ["reviewer", agentFile(`${base}, Agent(expert, ui-ux, architect, Explore)`)],
    ["dev", agentFile(base)],
    ["po", agentFile("Read, Grep, Glob")],
    ["po", "---\nname: listed\ntools:\n  - Read\n  - Write\n  - Edit\n  - Bash\n  - Skill\n---\n"],
    ["dev", null],
  ];

  // Act
  const blocked = cases.map(
    ([role, definition]) => agentProblems(role, "someone", definition).length > 0,
  );

  // Assert
  assert.deepEqual(blocked, [false, false, false, false, true, true, true, false, false]);
});

test("setup: roles that may follow the catalog's files may read their folders, without adding them", async () => {
  // Arrange
  const clashing = fakeHerdr();
  const clean = fakeHerdr();
  const clashes = {
    names: ["verify"],
    commandsDir: "/home/me/.claude-other/commands",
    readable: ["/home/me/.claude-other/commands", "/home/me/.claude/commands"],
  };

  // Act
  await createHerdrConductor(
    { slug: "OC-1", repo: "/repo", workDir: "/w", kind: "claude", clashes },
    clashing.deps,
  ).ensure("verifier");
  await createHerdrConductor(
    {
      slug: "OC-1",
      repo: "/repo",
      workDir: "/w",
      kind: "claude",
      clashes: { ...clashes, names: [] },
    },
    clean.deps,
  ).ensure("verifier");

  // Assert
  const [withClash] = callsOf(clashing.calls, "agent", "start");
  const [without] = callsOf(clean.calls, "agent", "start");
  assert.deepEqual(settingsOf(withClash).permissions?.allow, clashes.readable.map(readRule));
  assert.equal(settingsOf(without).permissions, undefined);
  assert.equal(withClash?.includes("--add-dir"), false);
});

test("settle: replaces the role's last verdict, so a rerun reads the conductor's decision", async () => {
  // Arrange
  const herdr = fakeHerdr();
  herdr.files.set(`${DONE_DIR}/reviewer.done`, "NITS two nits");

  // Act
  await conductorFor(herdr).settle?.("reviewer", "CLEAN nits accepted after the last round");

  // Assert
  assert.equal(
    parseVerdict(herdr.files.get(`${DONE_DIR}/reviewer.done`) ?? null)?.verdict,
    "CLEAN",
  );
});

/** A fake reader over a map of files. */
function readerOf(files: Record<string, string>) {
  return async (file: string) => files[file] ?? null;
}

test("findClashes: only a project command or skill that differs from the catalog's is a clash", async () => {
  // Arrange
  const env = { CLAUDE_CONFIG_DIR: "/cfg" };
  const read = readerOf({
    "/cfg/commands/verify.md": "catalog verify",
    "/cfg/commands/plan.md": "catalog plan",
    "/cfg/commands/implement.md": "catalog implement",
    "/repo/.claude/skills/verify/SKILL.md": "project quality suite",
    "/repo/.claude/commands/plan.md": "catalog plan",
    "/repo/.claude/commands/publish.md": "project publish",
  });

  // Act
  const { names, commandsDir } = await findClashes("/repo", "claude", env, read);

  // Assert
  assert.deepEqual(names, ["verify"]);
  assert.equal(commandsDir, "/cfg/commands");
});

test("defaultAgent: the agent the settings make every session, local first, or none", async () => {
  // Arrange
  const env = { CLAUDE_CONFIG_DIR: "/cfg" };
  const cases = [
    readerOf({ "/repo/.claude/settings.json": JSON.stringify({ agent: "product-owner" }) }),
    readerOf({
      "/repo/.claude/settings.json": JSON.stringify({ agent: "product-owner" }),
      "/repo/.claude/settings.local.json": JSON.stringify({ agent: "architect" }),
    }),
    readerOf({ "/cfg/settings.json": JSON.stringify({ agent: "mine" }) }),
    readerOf({ "/repo/.claude/settings.json": JSON.stringify({ permissions: {} }) }),
    readerOf({ "/repo/.claude/settings.json": "not json" }),
  ];

  // Act
  const agents = await Promise.all(cases.map((read) => defaultAgent("/repo", env, read)));

  // Assert
  assert.deepEqual(agents, ["product-owner", "architect", "mine", null, null]);
});

test("findAgentDefinition: finds an agent by its name line, in subfolders too, not by file name", async () => {
  // Arrange
  const root = await mkdtemp(join(tmpdir(), "swarm-agents-"));
  await mkdir(join(root, "team"), { recursive: true });
  await writeFile(join(root, "team", "senior_dev.md"), "---\nname: senior-developer\n---\nBuilds.");
  await writeFile(join(root, "foo.md"), "---\nname: bar\n---\nOther.");

  // Act
  const [byName, byFileName, missing] = await Promise.all([
    findAgentDefinition([join(root, "absent"), root], "senior-developer"),
    findAgentDefinition([root], "foo"),
    findAgentDefinition([root], "nobody"),
  ]);

  // Assert
  assert.ok(byName?.includes("Builds."));
  assert.equal(byFileName, null);
  assert.equal(missing, null);
});

test("runPipeline: checks that passed since the last fix are skipped, but only when the run starts at a check", async () => {
  // Arrange
  const fromInspect = scriptedConductor({});
  const trusted = scriptedConductor({});
  const fromImplement = scriptedConductor({});

  // Act
  await runPipeline({ ...OPTIONS, from: "inspect" }, fromInspect.conductor);
  await runPipeline({ ...OPTIONS, from: "inspect" }, trusted.conductor, ["verify"]);
  await runPipeline({ ...OPTIONS, from: "implement" }, fromImplement.conductor, [
    "verify",
    "inspect",
  ]);

  // Assert
  assert.deepEqual(fromInspect.steps, [stepOf("inspect"), stepOf("verify")]);
  assert.deepEqual(trusted.steps, [stepOf("inspect")]);
  assert.deepEqual(fromImplement.steps, [stepOf("implement"), stepOf("inspect"), stepOf("verify")]);
});

test("checksPassedSinceFix: lists verify and review only when they passed after the last fix", () => {
  // Arrange
  const { implement, verify, inspect } = STAGES;
  const cases: LaneRecords[] = [
    { implement: at(implement.pass, 1), verify: at(verify.pass, 2), inspect: at(inspect.pass, 3) },
    { implement: at(implement.pass, 4), verify: at(verify.pass, 2), inspect: at(inspect.pass, 5) },
    { implement: at(implement.pass, 4), verify: at(verify.pass, 2), inspect: at(inspect.pass, 3) },
    { implement: at(implement.pass, 1), verify: at(verify.pass, 2, "/verify staging issue-200") },
  ];

  // Act
  const passed = cases.map((records) => checksPassedSinceFix(records, VERIFY));
  const withoutTarget = cases.map((records) => checksPassedSinceFix(records, undefined));

  // Assert
  assert.deepEqual(passed, [["verify", "inspect"], ["inspect"], [], []]);
  assert.deepEqual(withoutTarget, [["verify", "inspect"], ["inspect"], [], ["verify"]]);
});

test("parseArgs: --agent accepts a plugin's namespaced agent", () => {
  // Arrange
  const argv = ["OC-1", "--agent", "dev=acme-toolkit:senior-dev"];

  // Act
  const { agents } = parseArgs(argv);

  // Assert
  assert.deepEqual(agents, { dev: "acme-toolkit:senior-dev" });
});

test("agentProblems: reads every YAML form of tools, with comments and several Agent entries, and disallowedTools takes tools away", () => {
  // Arrange
  const definition = (lines: string) => `---\nname: a\n${lines}\n---\nPrompt.`;
  const cases: [Role, string][] = [
    ["po", "tools: [Read, Write, Edit, Bash, Skill]"],
    ["po", 'tools: "Read, Write, Edit, Bash, Skill"'],
    ["po", "tools:\n- Read\n- Write\n- Edit\n- Bash\n- Skill"],
    ["dev", 'tools: ["Read", "Write", "Edit", "Bash", "Skill", "Agent(Machop)"]'],
    ["verifier", "disallowedTools: Agent(Explore)"],
    ["po", "tools: Read, Write, Edit, Bash, Skill # least privilege"],
    ["verifier", "tools: Read, Write, Edit, Bash, Skill, Agent(Explore), Agent(Ditto)"],
    ["verifier", "disallowedTools: Bash, Agent"],
    ["verifier", "disallowedTools: Agent(Ditto)"],
    ["verifier", "disallowedTools: Agent(Explore), Agent(Ditto)"],
    ["po", "tools: [Read, Grep]"],
    ["po", "tools: Read, Write, Edit, Bash"],
  ];

  // Act
  const blocked = cases.map(
    ([role, lines]) => agentProblems(role, "a", definition(lines)).length > 0,
  );

  // Assert
  assert.deepEqual(blocked, [
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    true,
    true,
    true,
    true,
    true,
  ]);
});

test("lanes: a lane whose /publish stops still counts as finished, so its dependents wait for a manual /publish", async () => {
  // Arrange
  const { files } = timedFiles(FINISHED_LANE);
  const herdr = fakeHerdr({
    onWait: [() => void files.write(`${LANE_DIR}/publish.done`, "STOPPED gates red")],
  });
  const lanes = createLanes({
    options: { ...OPTIONS, slug: "issue-197", from: "implement", publish: true },
    repo: "/repo",
    workDir: "/w",
    env: {},
    umbrella: {
      async step() {
        return { verdict: "DONE", reason: "" };
      },
      log() {},
      async notify() {},
    },
    deps: { ...herdr.deps, files },
    git: laneGit({ pushed: false }),
  });

  // Act
  const outcome = await lanes.run(SUB, null);

  // Assert
  assert.equal(outcome.status, "ready");
  assert.ok(
    callsOf(herdr.calls, "notification", "show").some((call) =>
      call.join(" ").includes("/publish issue-200"),
    ),
  );
});

test("lanes: a lane resumed at verify after a clean review is not reviewed again", async () => {
  // Arrange
  const { lanes, herdr } = laneHarness({
    seed: [
      [`${LANE_DIR}/verifier.done`, "PASS", 2],
      [`${LANE_DIR}/verifier.sent`, LANE_VERIFY, 2],
      [`${LANE_DIR}/dev.done`, "DONE", 4],
      [`${LANE_DIR}/reviewer.done`, "CLEAN", 5],
      [`${LANE_DIR}/reviewer.tree`, TREE, 5],
    ],
    onWait: [async (files) => files.write(`${LANE_DIR}/verifier.done`, "PASS")],
  });

  // Act
  const outcome = await lanes.run(SUB, null);

  // Assert
  assert.equal(outcome.status, "ready");
  assert.equal(promptsTo(herdr.calls, agentName("issue-200", "verifier")).at(-1), LANE_VERIFY);
  assert.deepEqual(promptsTo(herdr.calls, agentName("issue-200", "reviewer")), []);
});

test("lanes: a lane the conductor published counts as published at once, for the lanes after it", async () => {
  // Arrange
  const { files } = timedFiles(FINISHED_LANE);
  const herdr = fakeHerdr({
    onWait: [() => void files.write(`${LANE_DIR}/publish.done`, "DONE PR #40 opened")],
  });
  const lanes = createLanes({
    options: { ...OPTIONS, slug: "issue-197", from: "implement", publish: true },
    repo: "/repo",
    workDir: "/w",
    env: {},
    umbrella: {
      async step() {
        return { verdict: "DONE", reason: "" };
      },
      log() {},
      async notify() {},
    },
    deps: { ...herdr.deps, files },
    git: laneGit({ pushed: true }),
  });

  // Act
  await lanes.run(SUB, null);
  const branch = await lanes.awaitPublish(SUB);

  // Assert
  assert.equal(branch, "swarm/issue-200");
});

test("lanes: a lane the conductor published in an earlier run counts as published after its remote branch is gone, unless fixed since", async () => {
  // Arrange
  const published = laneHarness({
    seed: [...FINISHED_LANE, [`${LANE_DIR}/publish.done`, "DONE PR #40 opened", 6]],
    pushed: true,
    upstream: false,
  });
  const fixedSince = laneHarness({
    pushed: true,
    upstream: false,
    seed: [
      ...FINISHED_LANE,
      [`${LANE_DIR}/publish.done`, "DONE PR #40 opened", 6],
      [`${LANE_DIR}/dev.done`, "DONE new unit", 7],
    ],
  });
  const stopped = laneHarness({
    pushed: true,
    upstream: false,
    seed: [...FINISHED_LANE, [`${LANE_DIR}/publish.done`, "STOPPED gates red", 6]],
  });
  const neverPushed = laneHarness({
    seed: [...FINISHED_LANE, [`${LANE_DIR}/publish.done`, "DONE gates red, see output", 6]],
  });

  // Act
  const branches = await Promise.all(
    [published, fixedSince, stopped, neverPushed].map(({ lanes }) => lanes.published(SUB)),
  );

  // Assert
  assert.deepEqual(branches, ["swarm/issue-200", null, null, null]);
});

test("checksPassedSinceFix: a check given on another tree, edited by hand since, no longer counts", () => {
  // Arrange
  const { implement, verify, inspect } = STAGES;
  const records = (tree?: string): LaneRecords => ({
    implement: at(implement.pass, 1),
    verify: { ...at(verify.pass, 2), ...(tree ? { tree } : {}) },
    inspect: { ...at(inspect.pass, 3), ...(tree ? { tree } : {}) },
  });

  // Act
  const passed = [
    checksPassedSinceFix(records("t1"), VERIFY, "t1"),
    checksPassedSinceFix(records("t1"), VERIFY, "t2"),
    checksPassedSinceFix(records(), VERIFY, "t1"),
    checksPassedSinceFix(records("t1"), VERIFY, ""),
  ];
  const resumed = [
    resumePhase(records("t1"), VERIFY, "t1"),
    resumePhase(records("t1"), VERIFY, "t2"),
    resumePhase({ ...records("t1"), verify: undefined }, VERIFY, "t2"),
  ];

  // Assert
  assert.deepEqual(passed, [["verify", "inspect"], [], [], []]);
  assert.deepEqual(resumed, ["publish", "inspect", "inspect"]);
});

test("step: records the tree each verdict was given on", async () => {
  // Arrange
  const herdr = fakeHerdr({ onWait: [(files) => files.set(`${DONE_DIR}/verifier.done`, "PASS")] });
  herdr.files.set(`${DONE_DIR}/verifier.tree`, "stale");

  // Act
  await conductorFor(herdr).step("verifier", "/verify local OC-1");

  // Assert
  assert.equal(herdr.files.get(`${DONE_DIR}/verifier.tree`), TREE);
});

test("workingTree: changes with any edit, tracked or untracked, and stages nothing", async () => {
  // Arrange
  const repo = await mkdtemp(join(tmpdir(), "swarm-tree-repo-"));
  const run = (...args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      encoding: "utf8",
    });
  run("init", "-q");
  await writeFile(join(repo, "a.txt"), "one\n");
  run("add", "a.txt");
  run("commit", "-q", "-m", "init");

  // Act
  const clean = await workingTree(repo);
  await writeFile(join(repo, "a.txt"), "two\n");
  const edited = await workingTree(repo);
  await writeFile(join(repo, "b.txt"), "new\n");
  const untracked = await workingTree(repo);

  // Assert
  assert.equal(clean, run("rev-parse", "HEAD^{tree}").trim());
  assert.equal(new Set([clean, edited, untracked]).size, 3);
  assert.equal(run("diff", "--cached", "--name-only"), "");
});

test("agentProblems: list comments and blank lines, an empty tools (inherit all), and CRLF files read right", () => {
  // Arrange
  const crlf = ["---", "name: a", "tools: Read, Write, Edit, Bash, Skill", "---", "Prompt."].join(
    "\r\n",
  );
  const cases = [
    "---\nname: a\ntools:\n  - Read\n  # files\n  - Write\n\n  - Edit\n  - Bash\n  - Skill\nmodel: opus\n---\n",
    "---\nname: a\ntools:\nmodel: opus\n---\n",
    "---\nname: a\ntools: ~\n---\n",
    crlf,
    "---\nname: a\ntools: []\n---\n",
    ["---", "name: a", "tools: Read, Write", "---"].join("\r\n"),
  ];

  // Act
  const blocked = cases.map((definition) => agentProblems("po", "a", definition).length > 0);

  // Assert
  assert.deepEqual(blocked, [false, false, false, false, true, true]);
});

test("lanes: a lane edited by hand since its checks passed is checked again before it is ready", async () => {
  // Arrange
  const stale = FINISHED_LANE.map(([file, text, time]): [string, string, number] =>
    file.endsWith(".tree") ? [file, "tree-before-edit", time] : [file, text, time],
  );
  const { lanes, herdr } = laneHarness({
    seed: stale,
    onWait: [
      async (files) => files.write(`${LANE_DIR}/reviewer.done`, "CLEAN"),
      async (files) => files.write(`${LANE_DIR}/verifier.done`, "PASS"),
    ],
  });

  // Act
  const outcome = await lanes.run(SUB, null);

  // Assert
  assert.equal(outcome.status, "ready");
  assert.equal(promptsTo(herdr.calls, agentName("issue-200", "verifier")).at(-1), LANE_VERIFY);
  assert.equal(promptsTo(herdr.calls, agentName("issue-200", "reviewer")).at(-1), "/inspect");
});

test("step: a publish gets its own verdict meanings in the brief, not the dev's", async () => {
  // Arrange
  const herdr = fakeHerdr({
    onWait: [(files) => files.set(`${DONE_DIR}/publish.done`, "DONE PR #9")],
  });

  // Act
  await conductorFor(herdr).step("dev", "/publish OC-1", undefined, "publish");

  // Assert
  const brief = promptsTo(herdr.calls, agentName("OC-1", "dev")).find((text) =>
    text.startsWith("You are"),
  );
  assert.ok(brief?.includes(PUBLISH_VERDICTS.DONE ?? "?"));
  assert.ok(brief?.includes(`${DONE_DIR}/publish.done`));
  assert.ok(!brief?.includes(ROLES.dev.verdicts.DONE ?? "?"));
});

test("lanes: a pushed lane held back only by uncommitted changes tells the user once, then counts when they are gone", async () => {
  // Arrange
  const notes: string[] = [];
  const state = { status: " M package-lock.json\n?? src/new.ts", sleeps: 0 };
  const base = laneGit({ pushed: true });
  const git = async (cwd: string, ...args: string[]) =>
    args.join(" ") === "status --porcelain --untracked-files=normal"
      ? state.status
      : base(cwd, ...args);
  const herdr = fakeHerdr();
  const lanes = createLanes({
    options: { ...OPTIONS, slug: "issue-197", from: "implement" },
    repo: "/repo",
    workDir: "/w",
    env: {},
    umbrella: {
      async step() {
        return { verdict: "DONE", reason: "" };
      },
      log() {},
      async notify(title, body) {
        notes.push(`${title} ${body}`);
      },
    },
    deps: {
      ...herdr.deps,
      async sleep() {
        state.sleeps += 1;
        if (state.sleeps === 3) state.status = "";
      },
    },
    git,
  });

  // Act
  const branch = await lanes.awaitPublish(SUB);

  // Assert
  assert.equal(branch, "swarm/issue-200");
  assert.equal(notes.length, 1);
  assert.ok(notes[0]?.includes("src/new.ts"));
  assert.ok(notes[0]?.includes("package-lock.json"));
});

test("agentProblems: values folded onto more lines and > or | blocks read whole", () => {
  // Arrange
  const definition = (lines: string) => `---\nname: a\n${lines}\nmodel: opus\n---\nPrompt.`;
  const cases = [
    "tools: Read, Write, Edit,\n  Bash, Skill",
    "tools: >-\n  Read, Write, Edit, Bash, Skill",
    "tools: |\n  Read, Write, Edit, Bash, Skill",
    'tools: "Read, Write,\n  Edit, Bash, Skill"',
    "tools: Read, Write,\n  Edit",
  ];

  // Act
  const blocked = cases.map((lines) => agentProblems("po", "a", definition(lines)).length > 0);

  // Assert
  assert.deepEqual(blocked, [false, false, false, false, true]);
});

test("checkAgents: tool problems and unknown agents are warnings, never a refusal", async () => {
  // Arrange
  const repo = await mkdtemp(join(tmpdir(), "swarm-check-"));
  await mkdir(join(repo, ".claude", "agents"), { recursive: true });
  await writeFile(
    join(repo, ".claude", "agents", "architect.md"),
    "---\nname: architect\ntools: Read, Write, Edit, Bash, Skill, Agent(expert)\n---\n",
  );

  // Act
  const warnings = await checkAgents({ reviewer: "architect", dev: "plugin:senior-dev" }, repo, {
    CLAUDE_CONFIG_DIR: join(repo, "no-config"),
  });

  // Assert
  assert.equal(warnings.length, 2);
  assert.ok(warnings.some((warning) => warning.includes("Mewtwo")));
  assert.ok(warnings.some((warning) => warning.includes("plugin:senior-dev")));
});

test("setup: an OpenCode role that may follow the catalog's files is allowed to read their folder", async () => {
  // Arrange
  const clashing = fakeHerdr();
  const clean = fakeHerdr();
  const clashes = {
    names: ["verify"],
    commandsDir: "/home/me/.config/opencode/commands",
    readable: ["/home/me/.config/opencode/commands"],
  };

  // Act
  await createHerdrConductor(
    { slug: "OC-1", repo: "/repo", workDir: "/w", kind: "opencode", clashes },
    clashing.deps,
  ).ensure("verifier");
  await createHerdrConductor(
    {
      slug: "OC-1",
      repo: "/repo",
      workDir: "/w",
      kind: "opencode",
      clashes: { ...clashes, names: [] },
    },
    clean.deps,
  ).ensure("verifier");

  // Assert
  const configOf = (herdr: ReturnType<typeof fakeHerdr>) => {
    const [opened] = callsOf(herdr.calls, "workspace", "create");
    const pair = envOf(opened ?? []).find((value) => value.startsWith("OPENCODE_CONFIG_CONTENT="));
    return JSON.parse(pair?.split(/=(.*)/)[1] ?? "{}");
  };
  assert.deepEqual(configOf(clashing).permission, {
    external_directory: { "/home/me/.config/opencode/commands/**": "allow" },
  });
  assert.equal(configOf(clean).permission, undefined);
  assert.equal(configOf(clashing).model, opencodeModel(ROLE_MODELS.verifier));
});

test("findClashes: OpenCode's catalog commands follow XDG_CONFIG_HOME", async () => {
  // Arrange
  const read = readerOf({
    "/xdg/opencode/commands/verify.md": "catalog verify",
    "/repo/.opencode/commands/verify.md": "project verify",
  });

  // Act
  const { names, commandsDir } = await findClashes(
    "/repo",
    "opencode",
    { XDG_CONFIG_HOME: "/xdg" },
    read,
  );

  // Assert
  assert.deepEqual(names, ["verify"]);
  assert.equal(commandsDir, "/xdg/opencode/commands");
});

test("step: records a check's tree only when the code did not change while it ran", async () => {
  // Arrange
  const verdict = (files: Map<string, string>) => files.set(`${DONE_DIR}/verifier.done`, "PASS");
  const unchanged = fakeHerdr({ onWait: [verdict], trees: ["t1", "t1"] });
  const editedMeanwhile = fakeHerdr({ onWait: [verdict], trees: ["t1", "t2"] });

  // Act
  await conductorFor(unchanged).step("verifier", "/verify local OC-1");
  await conductorFor(editedMeanwhile).step("verifier", "/verify local OC-1");

  // Assert
  assert.equal(unchanged.files.get(`${DONE_DIR}/verifier.tree`), "t1");
  assert.equal(editedMeanwhile.files.get(`${DONE_DIR}/verifier.tree`), undefined);
});

test("step: a role found busy from the last run leaves no tree for its verdict", async () => {
  // Arrange
  const herdr = devStillOn("working", [devDone]);
  herdr.files.set(`${DONE_DIR}/dev.tree`, TREE);

  // Act
  await conductorFor(herdr).step("dev", "/implement OC-1");

  // Assert
  assert.equal(herdr.files.get(`${DONE_DIR}/dev.tree`), undefined);
});

test("lanes: a mapped agent the lane's worktree lacks is warned about, and its role starts without it", async () => {
  // Arrange
  const root = await mkdtemp(join(tmpdir(), "swarm-lane-agents-"));
  const repo = join(root, "app");
  const agent = "---\nname: senior-developer\n---\nBuilds.";
  await mkdir(join(repo, ".claude", "agents"), { recursive: true });
  await writeFile(join(repo, ".claude", "agents", "senior.md"), agent);
  const run = async (inWorktree: boolean) => {
    const worktree = join(`${repo}.swarm`, "issue-200");
    await mkdir(join(worktree, ".claude", "agents"), { recursive: true });
    if (inWorktree) await writeFile(join(worktree, ".claude", "agents", "senior.md"), agent);
    const notes: string[] = [];
    const herdr = fakeHerdr();
    const { files } = timedFiles(FINISHED_LANE);
    const lanes = createLanes({
      options: {
        ...OPTIONS,
        slug: "issue-197",
        from: "implement",
        agents: { dev: "senior-developer" },
      },
      defaultAgent: "product-owner",
      repo,
      workDir: "/w",
      env: { CLAUDE_CONFIG_DIR: join(root, "no-config") },
      umbrella: {
        async step() {
          return { verdict: "DONE", reason: "" };
        },
        log() {},
        async notify() {},
      },
      deps: {
        ...herdr.deps,
        files,
        herdr: async <T>(args: string[]): Promise<T> => {
          if (args[0] === "notification") notes.push(args.join(" "));
          return herdr.deps.herdr<T>(args);
        },
      },
      git: async (_cwd, ...args) =>
        args.join(" ") === "worktree list --porcelain" ? `worktree ${worktree}` : "",
    });
    await lanes.run(SUB, null);
    const [dev] = callsOf(herdr.calls, "agent", "start");
    return {
      warnings: notes.filter((note) => note.includes("senior-developer")),
      agent: valueAfter(dev ?? [], "--agent"),
      defaultAgentOff: settingsOf(dev).agent === "",
    };
  };

  // Act
  const missing = await run(false);
  const present = await run(true);

  // Assert
  assert.equal(missing.warnings.length, 1);
  assert.equal(missing.agent, undefined);
  assert.equal(missing.defaultAgentOff, true);
  assert.deepEqual(present.warnings, []);
  assert.equal(present.agent, "senior-developer");
});

test("setup: only the verifier starts with Claude in Chrome, and only in Claude Code", async () => {
  // Arrange
  const claude = fakeHerdr();
  const opencode = fakeHerdr();

  // Act
  await startAll(conductorFor(claude, "claude"));
  await startAll(conductorFor(opencode, "opencode"));

  // Assert
  const withChrome = (herdr: ReturnType<typeof fakeHerdr>) =>
    callsOf(herdr.calls, "agent", "start")
      .filter((call) => call.includes("--chrome"))
      .map(([, , name]) => name);
  assert.deepEqual(withChrome(claude), [agentName("OC-1", "verifier")]);
  assert.deepEqual(withChrome(opencode), []);
});
