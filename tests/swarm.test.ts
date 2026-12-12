import assert from "node:assert/strict";
import test from "node:test";

import {
  agentName,
  createHerdrRuntime,
  type Conductor,
  type Deps,
  type Kind,
  type Options,
  type Outcome,
  parseArgs,
  type Role,
  ROLES,
  roleBrief,
  runPipeline,
  summary,
} from "../skills/swarm/scripts/swarm.ts";

const OPTIONS: Options = {
  slug: "OC-1",
  ticket: "OC-1",
  kind: "claude",
  from: "investigate",
  rounds: 3,
  verify: "local",
};

// A conductor whose roles answer from a script: verdicts[role] is consumed in order, and any
// role without a scripted answer reports DONE.
const scripted = (verdicts: Partial<Record<Role, string[]>>) => {
  const queues = new Map(
    Object.entries(verdicts).map(([role, list]) => [role, [...list]]),
  );
  const steps: string[] = [];
  const rt: Conductor = {
    log: () => {},
    step: (role, prompt) => {
      steps.push(`${role} ${prompt}`);
      return queues.get(role)?.shift() ?? "DONE";
    },
  };
  return { rt, steps };
};

test("a clean run walks every phase once and stops before /publish", () => {
  // Arrange
  const { rt, steps } = scripted({ verifier: ["PASS"], reviewer: ["CLEAN"] });

  // Act
  const outcome = runPipeline(OPTIONS, rt);

  // Assert
  assert.deepEqual(outcome, { status: "ready", phase: "publish" });
  assert.deepEqual(steps, [
    "po /investigate OC-1",
    "lead /plan OC-1",
    "dev /implement OC-1",
    "verifier /verify local OC-1",
    "reviewer /inspect",
  ]);
  assert.equal(
    steps.some((step) => step.includes("/publish")),
    false,
  );
});

test("a failed verify goes back to the developer and verifies again", () => {
  // Arrange
  const { rt, steps } = scripted({
    verifier: ["FAIL", "PASS"],
    reviewer: ["CLEAN"],
  });

  // Act
  const outcome = runPipeline({ ...OPTIONS, from: "verify" }, rt);

  // Assert
  assert.equal(outcome.status, "ready");
  assert.deepEqual(steps, [
    "verifier /verify local OC-1",
    "dev /implement OC-1",
    "verifier /verify local OC-1",
    "reviewer /inspect",
  ]);
});

test("review findings go back to the developer and are reviewed again", () => {
  // Arrange
  const { rt, steps } = scripted({ reviewer: ["CHANGES", "CLEAN"] });

  // Act
  const outcome = runPipeline({ ...OPTIONS, from: "inspect" }, rt);

  // Assert
  assert.equal(outcome.status, "ready");
  assert.deepEqual(steps, [
    "reviewer /inspect",
    "dev /implement OC-1",
    "reviewer /inspect",
  ]);
});

test("the verify loop gives up after the last round without another fix", () => {
  // Arrange
  const { rt, steps } = scripted({ verifier: ["FAIL", "FAIL"] });

  // Act
  const outcome = runPipeline({ ...OPTIONS, from: "verify", rounds: 2 }, rt);

  // Assert
  assert.deepEqual(outcome, {
    status: "exhausted",
    phase: "verify",
    verdict: "FAIL",
  });
  assert.deepEqual(steps, [
    "verifier /verify local OC-1",
    "dev /implement OC-1",
    "verifier /verify local OC-1",
  ]);
});

test("a blocked verify stops the pipeline instead of sending it to the developer", () => {
  // Arrange
  const { rt, steps } = scripted({ verifier: ["BLOCKED"] });

  // Act
  const outcome = runPipeline({ ...OPTIONS, from: "verify" }, rt);

  // Assert
  assert.deepEqual(outcome, {
    status: "blocked",
    phase: "verify",
    verdict: "BLOCKED",
  });
  assert.deepEqual(steps, ["verifier /verify local OC-1"]);
});

test("a role that stops ends the pipeline at its phase", () => {
  // Arrange
  const { rt, steps } = scripted({ lead: ["STOPPED"] });

  // Act
  const outcome = runPipeline(OPTIONS, rt);

  // Assert
  assert.deepEqual(outcome, {
    status: "stopped",
    phase: "plan",
    verdict: "STOPPED",
  });
  assert.deepEqual(steps, ["po /investigate OC-1", "lead /plan OC-1"]);
});

test("a developer who stops mid-loop ends the pipeline at implement", () => {
  // Arrange
  const { rt } = scripted({ verifier: ["FAIL"], dev: ["STOPPED"] });

  // Act
  const outcome = runPipeline({ ...OPTIONS, from: "verify" }, rt);

  // Assert
  assert.deepEqual(outcome, {
    status: "stopped",
    phase: "implement",
    verdict: "STOPPED",
  });
});

test("the verify target and the ticket reach their commands", () => {
  // Arrange
  const { rt, steps } = scripted({ verifier: ["PASS"], reviewer: ["CLEAN"] });
  const options: Options = {
    ...OPTIONS,
    ticket: "add a logout button",
    verify: "env https://staging.example.com",
  };

  // Act
  runPipeline(options, rt);

  // Assert
  assert.equal(steps[0], "po /investigate add a logout button");
  assert.equal(steps[3], "verifier /verify env https://staging.example.com OC-1");
});

test("parseArgs defaults to Claude, the ticket to the slug, and keeps free-text tickets", () => {
  // Arrange
  const cases = [
    ["OC-12"],
    ["logout", "add", "a", "logout", "button", "--rounds", "2"],
    ["OC-12", "--kind", "opencode", "--from", "verify", "--verify", "env https://x.test"],
  ];

  // Act
  const parsed = cases.map(parseArgs);

  // Assert
  assert.deepEqual(parsed, [
    { slug: "OC-12", ticket: "OC-12", kind: "claude", from: "investigate", rounds: 3, verify: "local" },
    { slug: "logout", ticket: "add a logout button", kind: "claude", from: "investigate", rounds: 2, verify: "local" },
    { slug: "OC-12", ticket: "OC-12", kind: "opencode", from: "verify", rounds: 3, verify: "env https://x.test" },
  ]);
});

test("parseArgs rejects bad input", () => {
  // Arrange
  const cases = [
    [],
    ["OC-1", "--from", "ship"],
    ["OC-1", "--kind", "codex"],
    ["OC-1", "--rounds", "0"],
    ["OC-1", "--rounds"],
    ["OC-1", "--yolo"],
    ["../etc"],
  ];

  // Act
  const accepted = cases.filter((argv) => {
    try {
      parseArgs(argv);
      return true;
    } catch {
      return false;
    }
  });

  // Assert
  assert.deepEqual(accepted, [], "every bad input must throw");
});

test("agent names fit herdr's name rule", () => {
  // Arrange
  const slugs = ["OC-123", "gh-7", "1-very.long.slug-for-a-very-long-feature-name"];
  const roles = Object.keys(ROLES) as Role[];

  // Act
  const names = slugs.flatMap((slug) => roles.map((role) => agentName(slug, role)));

  // Assert
  assert.equal(agentName("OC-123", "dev"), "dev-oc-123");
  assert.deepEqual(
    names.filter((name) => !/^[a-z][a-z0-9_-]{0,31}$/.test(name)),
    [],
  );
});

test("each role's brief is one line naming the slug, its done file, and its verdict words", () => {
  // Arrange
  const expected: Record<Role, string[]> = {
    po: ["DONE", "STOPPED"],
    lead: ["DONE", "STOPPED"],
    dev: ["DONE", "STOPPED"],
    verifier: ["PASS", "FAIL", "BLOCKED", "STOPPED"],
    reviewer: ["CLEAN", "CHANGES", "STOPPED"],
  };

  // Act
  const briefs = (Object.keys(expected) as Role[]).map((role) => ({
    role,
    text: roleBrief(role, "OC-9", `/w/OC-9/swarm/${role}.done`),
  }));

  // Assert
  assert.deepEqual(
    briefs
      .filter(
        ({ role, text }) =>
          text.includes("\n") ||
          !text.includes("slug is OC-9") ||
          !text.includes(`/w/OC-9/swarm/${role}.done`) ||
          !expected[role].every((word) => text.includes(`${word} if `)),
      )
      .map(({ role }) => role),
    [],
  );
});

test("summary tells you what to do next and how to resume", () => {
  // Arrange
  const outcomes: Outcome[] = [
    { status: "ready", phase: "publish" },
    { status: "blocked", phase: "verify", verdict: "BLOCKED" },
    { status: "exhausted", phase: "inspect", verdict: "CHANGES" },
    { status: "stopped", phase: "plan", verdict: "STOPPED" },
  ];

  // Act
  const lines = outcomes.map((outcome) => summary(outcome, "OC-1"));

  // Assert
  assert.match(lines[0], /run \/publish OC-1 in the dev tab/);
  assert.match(lines[1], /swarm OC-1 --from verify$/);
  assert.match(lines[2], /swarm OC-1 --from inspect$/);
  assert.match(lines[3], /swarm OC-1 --from plan$/);
});

// A fake herdr: records every call; `agent wait` calls run the scripted hooks in order, so a
// test can make the done file appear (or not) at a chosen moment.
type Hook = (files: Map<string, string>) => void;

const fakeHerdr = ({
  onWait = [],
  agents = [],
}: { onWait?: Hook[]; agents?: { name: string }[] } = {}) => {
  const calls: string[] = [];
  const waits = [...onWait];
  const files = new Map<string, string>();
  const deps: Deps = {
    herdr: (args) => {
      calls.push(args.join(" "));
      const [group, verb] = args;
      if (group === "agent" && verb === "wait") waits.shift()?.(files);
      if (group === "agent" && verb === "get") return { agent: { agent_status: "idle" } };
      if (group === "agent" && verb === "list") return { agents };
      if (group === "workspace" && verb === "list") return { workspaces: [] };
      if (group === "workspace" && verb === "create")
        return {
          workspace: { workspace_id: "w9" },
          tab: { tab_id: "w9:t1" },
          root_pane: { pane_id: "w9:p1" },
        };
      if (group === "tab" && verb === "create")
        return { root_pane: { pane_id: `w9:p${calls.length}` } };
      return {};
    },
    files: {
      read: (file) => files.get(file) ?? null,
      remove: (file) => void files.delete(file),
      mkdir: () => {},
    },
    sleep: () => {},
    log: () => {},
  };
  return { calls, files, deps };
};

const context = (kind: Kind = "claude") => ({
  slug: "OC-1",
  repo: "/repo",
  workDir: "/w",
  kind,
});

// The brief is long; tests check its position, not its text.
const brief = (call: string) => call.includes("You are the ");

test("a step briefs the role, runs the command, and returns the verdict it writes", () => {
  // Arrange
  const herdr = fakeHerdr({
    onWait: [(files) => files.set("/w/OC-1/swarm/dev.done", "done\n")],
  });
  const rt = createHerdrRuntime(context(), herdr.deps);

  // Act
  const verdict = rt.step("dev", "/implement OC-1");

  // Assert
  assert.equal(verdict, "DONE");
  assert.equal(brief(herdr.calls[1]), true);
  assert.deepEqual(herdr.calls.filter((call) => !brief(call)), [
    "agent prompt dev-oc-1 /clear",
    "agent prompt dev-oc-1 /implement OC-1 --wait",
    "agent wait dev-oc-1",
  ]);
});

test("OpenCode roles start a new session with /new", () => {
  // Arrange
  const herdr = fakeHerdr({
    onWait: [(files) => files.set("/w/OC-1/swarm/reviewer.done", "CLEAN")],
  });
  const rt = createHerdrRuntime(context("opencode"), herdr.deps);

  // Act
  rt.step("reviewer", "/inspect");

  // Assert
  assert.equal(herdr.calls[0], "agent prompt reviewer-oc-1 /new");
});

test("a step that settles without a verdict notifies you and waits for your answer", () => {
  // Arrange — first settle: the agent asked a question; after you answer it finishes.
  const herdr = fakeHerdr({
    onWait: [
      () => {},
      () => {},
      (files) => files.set("/w/OC-1/swarm/verifier.done", "PASS"),
    ],
  });
  const rt = createHerdrRuntime(context(), herdr.deps);

  // Act
  const verdict = rt.step("verifier", "/verify local OC-1");

  // Assert
  assert.equal(verdict, "PASS");
  assert.deepEqual(herdr.calls.filter((call) => !brief(call)), [
    "agent prompt verifier-oc-1 /verify local OC-1 --wait",
    "agent wait verifier-oc-1",
    "agent get verifier-oc-1",
    "notification show verifier-oc-1 needs you --body Answer it in the verifier tab. --sound request",
    "agent wait verifier-oc-1 --until working",
    "agent wait verifier-oc-1",
  ]);
});

test("a step clears a stale verdict before it prompts", () => {
  // Arrange — a kept stale file would end the step at the first settle with CHANGES.
  const herdr = fakeHerdr({
    onWait: [
      () => {},
      () => {},
      (files) => files.set("/w/OC-1/swarm/reviewer.done", "CLEAN"),
    ],
  });
  herdr.files.set("/w/OC-1/swarm/reviewer.done", "CHANGES");
  const rt = createHerdrRuntime(context(), herdr.deps);

  // Act
  const verdict = rt.step("reviewer", "/inspect");

  // Assert
  assert.equal(verdict, "CLEAN");
});

test("setup opens one workspace with a tab and a session per role, of the chosen kind", () => {
  // Arrange
  const claude = fakeHerdr();
  const opencode = fakeHerdr();

  // Act
  createHerdrRuntime(context("claude"), claude.deps).setup();
  createHerdrRuntime(context("opencode"), opencode.deps).setup();

  // Assert
  const starts = (calls: string[]) => calls.filter((call) => call.startsWith("agent start"));
  assert.ok(claude.calls.includes("workspace create --cwd /repo --label swarm OC-1 --no-focus"));
  assert.deepEqual(
    starts(claude.calls).map((call) => call.split(" ")[2]),
    ["po-oc-1", "lead-oc-1", "dev-oc-1", "verifier-oc-1", "reviewer-oc-1"],
  );
  assert.deepEqual(
    starts(claude.calls).filter((call) => !/--kind claude .* -- -n \S+$/.test(call)),
    [],
  );
  assert.deepEqual(
    starts(opencode.calls).filter((call) => !/--kind opencode .* --$/.test(call)),
    [],
  );
});

test("setup reuses the sessions that are still running", () => {
  // Arrange
  const herdr = fakeHerdr({
    agents: (Object.keys(ROLES) as Role[]).map((role) => ({ name: agentName("OC-1", role) })),
  });
  const rt = createHerdrRuntime(context(), herdr.deps);

  // Act
  rt.setup();

  // Assert
  assert.deepEqual(herdr.calls, ["agent list"]);
});
