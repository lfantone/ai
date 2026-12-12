#!/usr/bin/env node
/**
 * swarm — the conductor for one ticket:
 *
 *   investigate → plan → implement → verify ⇄ implement → inspect ⇄ implement → (you: /publish)
 *
 * Each role is an agent session (Claude Code or OpenCode) in its own herdr tab, in a workspace
 * named after the slug. Files in the work dir carry the work between roles. Before each command
 * a role gets its rules as a message, among them: when the command is completely done, write a
 * verdict word to `<work dir>/swarm/<role>.done`. A role that settles without that file is
 * waiting for you: you get a notification, answer in its tab, and the conductor carries on.
 *
 *   node swarm.ts <slug> [ticket] [--kind claude|opencode] [--from <phase>] [--rounds <n>] [--verify <target>]
 *
 * Run it inside herdr, from the repository's checkout. Node runs this file natively (type
 * stripping), so it uses erasable TypeScript only.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const PHASES = [
  "investigate",
  "plan",
  "implement",
  "verify",
  "inspect",
] as const;
export type Phase = (typeof PHASES)[number];

export type Role = "po" | "lead" | "dev" | "verifier" | "reviewer";

interface RoleSpec {
  title: string;
  // Start a new session before every command. The verifier keeps its session so the
  // environment and the scenarios you approved in round 1 carry over.
  fresh: boolean;
  verdicts: Record<string, string>;
}

const DONE: Record<string, string> = {
  DONE: "the command finished",
  STOPPED: "you could not finish it, or the user told you to stop",
};

export const ROLES: Record<Role, RoleSpec> = {
  po: { title: "product owner", fresh: true, verdicts: DONE },
  lead: { title: "lead developer", fresh: true, verdicts: DONE },
  dev: { title: "developer", fresh: true, verdicts: DONE },
  verifier: {
    title: "verifier",
    fresh: false,
    verdicts: {
      PASS: "every scenario of the latest run passed",
      FAIL: "at least one scenario failed",
      BLOCKED: "a scenario could not run (environment, sign-in, access)",
      STOPPED: DONE.STOPPED,
    },
  },
  reviewer: {
    title: "reviewer",
    fresh: true,
    verdicts: {
      CLEAN: "your verdict is approve or approve-with-nits",
      CHANGES: "your verdict is request-changes",
      STOPPED: DONE.STOPPED,
    },
  },
};

export type Kind = "claude" | "opencode";

interface KindSpec {
  // The TUI command that starts a new session in place.
  fresh: string;
  // Native CLI arguments for `herdr agent start … -- <args>`.
  args: (name: string) => string[];
}

export const KINDS: Record<Kind, KindSpec> = {
  claude: { fresh: "/clear", args: (name) => ["-n", name] },
  opencode: { fresh: "/new", args: () => [] },
};

export interface Options {
  slug: string;
  ticket: string;
  kind: Kind;
  from: Phase;
  rounds: number;
  verify: string;
}

export const USAGE =
  "usage: swarm <slug> [ticket] [--kind claude|opencode] [--from investigate|plan|implement|verify|inspect] [--rounds <n>] [--verify <target>]";

const VALUED = new Set(["--kind", "--from", "--rounds", "--verify"]);

const isKind = (value: string): value is Kind => Object.hasOwn(KINDS, value);
const isPhase = (value: string): value is Phase =>
  (PHASES as readonly string[]).includes(value);

export function parseArgs(argv: string[]): Options {
  const raw: Record<string, string> = {
    kind: "claude",
    from: "investigate",
    rounds: "3",
    verify: "local",
  };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (VALUED.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      raw[arg.slice(2)] = value;
      i += 1;
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown option ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  const [slug, ...ticket] = positional;
  if (!slug) throw new Error("a slug is required");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug))
    throw new Error(`invalid slug "${slug}": use letters, digits, . _ -`);
  if (!isKind(raw.kind))
    throw new Error(`--kind must be one of ${Object.keys(KINDS).join(", ")}`);
  if (!isPhase(raw.from))
    throw new Error(`--from must be one of ${PHASES.join(", ")}`);
  const rounds = Number(raw.rounds);
  if (!Number.isInteger(rounds) || rounds < 1)
    throw new Error("--rounds must be a positive integer");
  return {
    slug,
    ticket: ticket.length ? ticket.join(" ") : slug,
    kind: raw.kind,
    from: raw.from,
    rounds,
    verify: raw.verify,
  };
}

// herdr agent names: [a-z][a-z0-9_-]{0,31}, unique among live agents.
export function agentName(slug: string, role: Role): string {
  const safe = slug.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
  return `${role}-${safe}`.slice(0, 32);
}

// One paragraph: it is sent as a chat message, so it must survive any TUI's input box.
export function roleBrief(role: Role, slug: string, doneFile: string): string {
  const { title, verdicts } = ROLES[role];
  const words = Object.entries(verdicts)
    .map(([word, meaning]) => `${word} if ${meaning}`)
    .join("; ");
  return [
    `You are the ${title} in a swarm pipeline for ${slug}; a script drives it and my next message is the workflow command to run.`,
    `The work dir slug is ${slug}: always use exactly that slug.`,
    "Stop and ask the user wherever the command says to; they answer in this tab.",
    `When the command is completely finished, and only then, write one word as the whole content of ${doneFile}: ${words}.`,
    "Never write that file before you are done or while you wait for the user, and never start the next workflow command yourself.",
    "Reply only with OK now.",
  ].join(" ");
}

export type Status = "ready" | "blocked" | "stopped" | "exhausted";

export interface Outcome {
  status: Status;
  phase: Phase | "publish";
  verdict?: string;
}

export interface Conductor {
  step(role: Role, prompt: string): string;
  log(message: string): void;
}

/**
 * The pipeline. `rt.step(role, prompt)` runs one workflow command in that role's tab and
 * returns its verdict word.
 */
export function runPipeline(
  { slug, ticket, from, rounds, verify }: Options,
  rt: Conductor,
): Outcome {
  const start = PHASES.indexOf(from);

  const once = (phase: Phase, role: Role, prompt: string): Outcome | null => {
    const verdict = rt.step(role, prompt);
    return verdict === "DONE" ? null : { status: "stopped", phase, verdict };
  };

  const loop = (
    phase: Phase,
    role: Role,
    prompt: string,
    pass: string,
    retry: string,
  ): Outcome | null => {
    for (let round = 1; round <= rounds; round += 1) {
      rt.log(`${phase}: round ${round} of ${rounds}`);
      const verdict = rt.step(role, prompt);
      if (verdict === pass) return null;
      if (verdict !== retry)
        return {
          status: verdict === "BLOCKED" ? "blocked" : "stopped",
          phase,
          verdict,
        };
      if (round === rounds) return { status: "exhausted", phase, verdict };
      const fixed = rt.step("dev", `/implement ${slug}`);
      if (fixed !== "DONE")
        return { status: "stopped", phase: "implement", verdict: fixed };
    }
    return null;
  };

  const steps: Record<Phase, () => Outcome | null> = {
    investigate: () => once("investigate", "po", `/investigate ${ticket}`),
    plan: () => once("plan", "lead", `/plan ${slug}`),
    implement: () => once("implement", "dev", `/implement ${slug}`),
    verify: () =>
      loop("verify", "verifier", `/verify ${verify} ${slug}`, "PASS", "FAIL"),
    inspect: () => loop("inspect", "reviewer", "/inspect", "CLEAN", "CHANGES"),
  };

  for (const phase of PHASES.slice(start)) {
    const outcome = steps[phase]();
    if (outcome) return outcome;
  }
  return { status: "ready", phase: "publish" };
}

export function summary(outcome: Outcome, slug: string): string {
  const resume = `swarm ${slug} --from ${outcome.phase}`;
  switch (outcome.status) {
    case "ready":
      return `${slug} is verified and reviewed: run /publish ${slug} in the dev tab.`;
    case "blocked":
      return `${outcome.phase} is BLOCKED: sort out the environment in the verifier tab, then run: ${resume}`;
    case "exhausted":
      return `${outcome.phase} still says ${outcome.verdict} after the last round: take over in the dev tab, then run: ${resume}`;
    case "stopped":
      return `${outcome.phase} stopped (${outcome.verdict}): see its tab, then run: ${resume}`;
  }
}

// ---------------------------------------------------------------------------
// herdr runtime
// ---------------------------------------------------------------------------

export class HerdrError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

// A herdr CLI call: arguments in, the response's `.result` out. Results are loose JSON; each
// call site casts to the few fields it reads.
export type Herdr = (args: string[]) => any;

export interface Files {
  read(file: string): string | null;
  remove(file: string): void;
  mkdir(dir: string): void;
}

export interface Deps {
  herdr: Herdr;
  files: Files;
  sleep(ms: number): void;
  log(message: string): void;
}

const parseJson = (text: string): { result?: unknown; error?: { code?: string; message?: string } } | null => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// herdr prints results on stdout and `{"error":{"code","message"}}` on stderr.
const herdrCli: Herdr = (args) => {
  const run = spawnSync("herdr", args, { encoding: "utf8" });
  const out = (run.stdout || "").trim();
  const err = (run.stderr || "").trim();
  const parsed = parseJson(out) ?? {};
  const error = parsed.error ?? parseJson(err)?.error;
  if (run.status !== 0 || error)
    throw new HerdrError(
      error?.code ?? "herdr_failed",
      error?.message ?? (err || out || `exit ${run.status}`),
    );
  return parsed.result ?? {};
};

const realDeps: Deps = {
  herdr: herdrCli,
  files: {
    read: (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null),
    remove: (file) => fs.rmSync(file, { force: true }),
    mkdir: (dir) => fs.mkdirSync(dir, { recursive: true }),
  },
  sleep: (ms) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
  log: (message) => console.log(`[swarm] ${message}`),
};

const SETTLED_ERRORS = new Set([
  "agent_prompt_stalled",
  "agent_blocked",
  "timeout",
]);

export function createHerdrRuntime(
  { slug, repo, workDir, kind }: { slug: string; repo: string; workDir: string; kind: Kind },
  deps: Partial<Deps> = {},
) {
  const { herdr, files, sleep, log } = { ...realDeps, ...deps };
  const swarmDir = path.join(workDir, slug, "swarm");
  const doneFile = (role: Role) => path.join(swarmDir, `${role}.done`);

  const notify = (title: string, body: string) => {
    try {
      herdr(["notification", "show", title, "--body", body, "--sound", "request"]);
    } catch {
      // A missed notification must not stop the pipeline; the log line still shows it.
    }
  };

  // A prompt whose settle is handled by the caller: a stalled or blocked submission is not fatal.
  const prompt = (name: string, text: string) => {
    try {
      herdr(["agent", "prompt", name, text, "--wait"]);
    } catch (error) {
      if (!(error instanceof HerdrError && SETTLED_ERRORS.has(error.code)))
        throw error;
    }
  };

  // A fresh tab's shell can take a moment to reach its prompt: retry the start briefly.
  const startAgent = (role: Role, pane: string) => {
    const name = agentName(slug, role);
    const args = [
      "agent", "start", name, "--kind", kind, "--pane", pane, "--timeout", "120000",
      "--", ...KINDS[kind].args(name),
    ];
    for (let attempt = 1; ; attempt += 1) {
      try {
        herdr(args);
        return;
      } catch (error) {
        if (!(error instanceof HerdrError)) throw error;
        // Blocked at startup, e.g. Claude Code's folder-trust prompt: the user answers it.
        if (error.code === "agent_not_ready") {
          notify(`${name} needs you`, `It stopped while starting up: answer it in the ${role} tab.`);
          log(`${name} is waiting for you while starting up: answer it in the ${role} tab`);
          herdr(["agent", "wait", name, "--until", "idle", "--until", "done"]);
          return;
        }
        if (error.code === "agent_name_taken" || attempt >= 10) throw error;
        sleep(500);
      }
    }
  };

  const setup = () => {
    files.mkdir(swarmDir);
    const { agents = [] } = herdr(["agent", "list"]) as {
      agents?: { name?: string | null }[];
    };
    const running = new Set(agents.map((agent) => agent.name));
    const missing = (Object.keys(ROLES) as Role[]).filter(
      (role) => !running.has(agentName(slug, role)),
    );
    if (missing.length === 0) return;
    const label = `swarm ${slug}`;
    const { workspaces = [] } = herdr(["workspace", "list"]) as {
      workspaces?: { label?: string; workspace_id: string }[];
    };
    let workspace = workspaces.find((ws) => ws.label === label)?.workspace_id;
    const panes: string[] = [];
    if (!workspace) {
      const created = herdr([
        "workspace", "create", "--cwd", repo, "--label", label, "--no-focus",
      ]) as {
        workspace: { workspace_id: string };
        tab: { tab_id: string };
        root_pane: { pane_id: string };
      };
      workspace = created.workspace.workspace_id;
      herdr(["tab", "rename", created.tab.tab_id, missing[0]]);
      panes.push(created.root_pane.pane_id);
    }
    for (const role of missing.slice(panes.length)) {
      const tab = herdr([
        "tab", "create", "--workspace", workspace, "--cwd", repo, "--label", role, "--no-focus",
      ]) as { root_pane: { pane_id: string } };
      panes.push(tab.root_pane.pane_id);
    }
    missing.forEach((role, index) => {
      log(`starting ${agentName(slug, role)} (${kind})`);
      startAgent(role, panes[index]);
    });
  };

  const state = (name: string): string | undefined =>
    (herdr(["agent", "get", name]) as { agent?: { agent_status?: string } })
      .agent?.agent_status;

  const step = (role: Role, command: string): string => {
    const name = agentName(slug, role);
    const file = doneFile(role);
    files.remove(file);
    if (ROLES[role].fresh) {
      herdr(["agent", "prompt", name, KINDS[kind].fresh]);
      sleep(1500);
    }
    prompt(name, roleBrief(role, slug, file));
    log(`${name} ← ${command}`);
    prompt(name, command);
    for (;;) {
      herdr(["agent", "wait", name]);
      const verdict = files.read(file)?.trim().split(/\s+/)[0]?.toUpperCase();
      if (verdict) {
        log(`${name} → ${verdict}`);
        return verdict;
      }
      const why = state(name) === "blocked" ? "is asking for approval" : "is waiting for you";
      notify(`${name} needs you`, `Answer it in the ${role} tab.`);
      log(`${name} ${why}: answer it in the ${role} tab`);
      herdr(["agent", "wait", name, "--until", "working"]);
    }
  };

  return { setup, step, log, notify };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

// The same folder the workflow commands resolve: ~/.agents/work/<main checkout's name>.
function workRoot(): string {
  const common = execFileSync(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8" },
  ).trim();
  const repoDir = common.replace(/\/\.git$/, "");
  return path.join(process.env.HOME ?? "", ".agents", "work", path.basename(repoDir));
}

function main(argv: string[]): number {
  let options: Options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`swarm: ${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  if (process.env.HERDR_ENV !== "1") {
    console.error("swarm: not running inside herdr. Start it from a herdr pane.");
    return 2;
  }
  let repo: string;
  let workDir: string;
  try {
    repo = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
    }).trim();
    workDir = workRoot();
  } catch {
    console.error("swarm: run it from the repository's checkout.");
    return 2;
  }
  const rt = createHerdrRuntime({ slug: options.slug, repo, workDir, kind: options.kind });
  try {
    rt.setup();
    const outcome = runPipeline(options, rt);
    const message = summary(outcome, options.slug);
    rt.log(message);
    rt.notify(`swarm ${options.slug}: ${outcome.status}`, message);
    return outcome.status === "ready" ? 0 : 1;
  } catch (error) {
    rt.log(`failed: ${(error as Error).message}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
