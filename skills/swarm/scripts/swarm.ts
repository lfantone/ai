#!/usr/bin/env node
/**
 * @file Conducts one ticket through the workflow commands, one agent session per role, each in
 * its own herdr tab:
 *
 *   investigate → plan → implement → verify ⇄ implement → inspect ⇄ implement → (you: /publish)
 *
 * Usage: `node swarm.ts <slug> [ticket] [--kind claude|opencode] [--from <phase>] [--rounds <n>]
 * [--verify <target>]`, inside herdr, from the repository's checkout.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs as parseCommandLine, promisify } from "node:util";

import {
  ensureWorktree,
  type Git,
  hasWorktree,
  type Lanes,
  laneBranch,
  parseSubtasks,
  publishedBranch,
  runSubtasks,
  type SplitResult,
  type Subtask,
} from "./subtasks.ts";

const execFileAsync = promisify(execFile);

export const PHASES = ["investigate", "plan", "implement", "verify", "inspect"] as const;

export type Phase = (typeof PHASES)[number];
export type Role = "po" | "lead" | "dev" | "verifier" | "reviewer";
export type Kind = "claude" | "opencode";
export type Status = "ready" | "blocked" | "stopped" | "exhausted" | "split";

/**
 * How a role behaves: its title in the brief, whether it starts each command in a new session,
 * and its verdict words.
 */
interface RoleSpec {
  title: string;
  fresh: boolean;
  verdicts: Record<string, string>;
}

/**
 * What differs between agent kinds: the TUI command for a new session and the flag that names
 * the session.
 */
interface KindSpec {
  newSession: string;
  nameFlag?: string;
  readDirFlag?: string;
  launch(choice: ModelChoice, agent?: string): Launch;
}

/** How a role's agent starts: native CLI arguments, and variables its tab must have. */
export interface Launch {
  args: string[];
  env: Record<string, string>;
}

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

/** A role's model: a tier (`haiku`, `sonnet`, `opus`) or a full model id, and its effort. */
export interface ModelChoice {
  model: string;
  effort: Effort;
}

export type Models = Record<Role, ModelChoice>;

/** The repository's own agents the user mapped to roles (`--agent dev=senior-developer`). */
export type RoleAgents = Partial<Record<Role, string>>;

/**
 * Workflow commands the repository also defines as its own command or skill, which would run
 * instead of the catalog's, and the folder of the catalog's command files.
 */
export interface Clashes {
  names: string[];
  commandsDir: string;
}

/**
 * The role that runs a phase, the verdict that ends it, the verdict that sends it back to the
 * developer, and the one that sends it back only while rounds are left (`polish`: nits that never
 * block the change).
 */
interface Stage {
  role: Role;
  pass: string;
  retry?: string;
  polish?: string;
  split?: string;
}

export interface Options {
  slug: string;
  ticket: string;
  kind: Kind;
  from: Phase;
  rounds: number;
  verify: string;
  models: Models;
  parallel: number;
  publish: boolean;
  agents: RoleAgents;
}

export interface Verdict {
  verdict: string;
  reason: string;
}

export interface Outcome {
  status: Status;
  phase: Phase | "publish";
  verdict?: string;
  reason?: string;
}

export interface Conductor {
  step(role: Role, command: string, slug?: string): Promise<Verdict>;
  log(message: string): void;
}

export type Herdr = <T>(args: string[]) => Promise<T>;

export interface Files {
  read(file: string): Promise<string | null>;
  write(file: string, text: string): Promise<void>;
  modified(file: string): Promise<number | null>;
  remove(file: string): Promise<void>;
  mkdir(dir: string): Promise<void>;
}

export interface Deps {
  herdr: Herdr;
  files: Files;
  sleep(ms: number): Promise<unknown>;
  log(message: string): void;
}

export interface HerdrConductor extends Conductor {
  setup(): Promise<void>;
  ensure(role: Role): Promise<void>;
  notify(title: string, body: string): Promise<void>;
}

/**
 * What a conductor drives: a slug in a checkout. A lane is a conductor for one sub-issue of a
 * `parent` run, in its own worktree, with its tabs in the parent's workspace.
 */
export interface Context {
  slug: string;
  repo: string;
  workDir: string;
  kind: Kind;
  env?: Record<string, string>;
  models?: Models;
  agents?: RoleAgents;
  clashes?: Clashes | null;
  parent?: string;
}

/**
 * What a conductor remembers about its own run: the agents it started, and whether it has sent a
 * command yet. Only a role it found running, at its first command, can still be on the last run's.
 */
interface RunState {
  started: Set<string>;
  commanded: boolean;
}

interface Session extends Context, Deps {
  env: Record<string, string>;
  models: Models;
  agents: RoleAgents;
  clashes: Clashes | null;
  run: RunState;
}

interface AgentList {
  agents?: { name?: string | null }[];
}

interface WorkspaceList {
  workspaces?: { label?: string; workspace_id: string }[];
}

interface CreatedWorkspace {
  workspace: { workspace_id: string };
  tab: { tab_id: string };
  root_pane: { pane_id: string };
}

interface CreatedTab {
  root_pane: { pane_id: string };
}

interface AgentInfo {
  agent?: { agent_status?: string };
}

const STOPPED = "you could not finish it, or the user told you to stop";

const FINISHED = {
  DONE: "the command finished",
  STOPPED,
};

export const ROLES: Record<Role, RoleSpec> = {
  po: { title: "product owner", fresh: true, verdicts: FINISHED },
  lead: {
    title: "lead developer",
    fresh: true,
    verdicts: {
      DONE: "the plan is approved and the work fits one change",
      SPLIT: "the plan splits the work into sub-issues, each with its own work dir and ticket.md",
      STOPPED,
    },
  },
  dev: { title: "developer", fresh: true, verdicts: FINISHED },
  verifier: {
    title: "verifier",
    fresh: false,
    verdicts: {
      PASS: "every scenario of the latest run passed",
      FAIL: "at least one scenario failed",
      BLOCKED: "a scenario could not run (environment, sign-in, access)",
      STOPPED,
    },
  },
  reviewer: {
    title: "reviewer",
    fresh: true,
    verdicts: {
      CLEAN: "your verdict is approve, with no open findings",
      NITS: "your verdict is approve-with-nits: only nits are open",
      CHANGES: "your verdict is request-changes",
      STOPPED,
    },
  },
};

/** The model each role starts with, unless `--model` or `--effort` says otherwise. */
export const ROLE_MODELS: Models = {
  po: { model: "opus", effort: "high" },
  lead: { model: "opus", effort: "high" },
  dev: { model: "sonnet", effort: "medium" },
  verifier: { model: "sonnet", effort: "medium" },
  reviewer: { model: "opus", effort: "medium" },
};

/** OpenCode model ids for the tiers: the GitHub Copilot ids the catalog installs by default. */
export const OPENCODE_MODELS: Record<string, string> = {
  haiku: "github-copilot/claude-haiku-5.5",
  sonnet: "github-copilot/claude-sonnet-5.5",
  opus: "github-copilot/claude-opus-5.5",
};

/**
 * Claude Code takes the model and effort as flags, and the role's agent when the user mapped one.
 * Any other role turns off the repository's default `agent` setting, which would make every role
 * that agent.
 */
function claudeLaunch({ model, effort }: ModelChoice, agent?: string): Launch {
  const persona = agent ? ["--agent", agent] : ["--settings", NO_PROJECT_AGENT];
  return { args: ["--model", model, "--effort", effort, ...persona], env: {} };
}

/**
 * OpenCode's TUI has no model flag. A standalone server reads `OPENCODE_CONFIG_CONTENT` from its
 * tab and layers it over the global config; the shared background service would ignore it.
 */
function opencodeLaunch(choice: ModelChoice): Launch {
  const config = JSON.stringify({ model: opencodeModel(choice) });
  return { args: ["--standalone"], env: { OPENCODE_CONFIG_CONTENT: config } };
}

/** The OpenCode model id with the effort as its variant: `github-copilot/claude-opus-5.5#high`. */
export function opencodeModel({ model, effort }: ModelChoice): string {
  return `${OPENCODE_MODELS[model] ?? model}#${effort}`;
}

export const KINDS: Record<Kind, KindSpec> = {
  claude: { newSession: "/clear", nameFlag: "-n", readDirFlag: "--add-dir", launch: claudeLaunch },
  opencode: { newSession: "/new", launch: opencodeLaunch },
};

export const STAGES: Record<Phase, Stage> = {
  investigate: { role: "po", pass: "DONE" },
  plan: { role: "lead", pass: "DONE", split: "SPLIT" },
  implement: { role: "dev", pass: "DONE" },
  verify: { role: "verifier", pass: "PASS", retry: "FAIL" },
  inspect: { role: "reviewer", pass: "CLEAN", retry: "CHANGES", polish: "NITS" },
};

export const USAGE = [
  "usage: swarm <slug> [ticket] [--kind claude|opencode] [--from <phase>] [--rounds <n>]",
  "             [--verify <target>] [--model <role>=<model>]... [--effort <role>=<level>]...",
  "             [--parallel <n>] [--publish] [--agent <role>=<agent>]...",
].join("\n");

/** The file in a run's swarm dir where the lead lists the sub-issues of a split. */
export const SUBTASKS_FILE = "subtasks.json";

const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NAME_MAX = 32;
const REASON_MAX = 200;
const START_ATTEMPTS = 10;
const START_RETRY_MS = 500;
const START_TIMEOUT_MS = "120000";
const NEW_SESSION_SETTLE_MS = 1500;
const PUBLISH_POLL_MS = 30_000;
const NO_PROJECT_AGENT = JSON.stringify({ agent: "" });
const AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SETTLED_ERRORS = ["agent_prompt_stalled", "timeout"];
const UNBLOCKED = ["--until", "idle", "--until", "working", "--until", "done"];
const BUSY_STATUSES = ["working", "blocked"];
const STARTED = ["--until", "working", "--until", "blocked"];

/**
 * Variables a role's tab must share with the conductor. New herdr tabs don't inherit the creator's
 * environment, and `CLAUDE_CONFIG_DIR` picks the Claude Code account.
 */
export const INHERITED_ENV = ["CLAUDE_CONFIG_DIR"] as const;

/** An error reported by the herdr CLI, with herdr's error code. */
export class HerdrError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

/** Tells whether `value` names an agent kind the conductor can start. */
function isKind(value: string): value is Kind {
  return Object.hasOwn(KINDS, value);
}

/** Tells whether `value` names a role. */
function isRole(value: string): value is Role {
  return Object.hasOwn(ROLES, value);
}

/** Tells whether `value` is an effort level. */
function isEffort(value: string): value is Effort {
  return (EFFORTS as readonly string[]).includes(value);
}

/**
 * Splits `role=value` assignments from a repeated option.
 * @throws when an assignment has no `=`, an unknown role, or an empty value.
 */
function parseAssignments(flag: string, assignments: string[] = []): [Role, string][] {
  return assignments.map(function parseAssignment(assignment): [Role, string] {
    const [role = "", value = ""] = assignment.split(/=(.*)/);
    assert.ok(
      isRole(role),
      `${flag} ${assignment}: the role must be one of ${Object.keys(ROLES).join(", ")}`,
    );
    assert.ok(value, `${flag} ${assignment}: give a value after =`);
    return [role, value];
  });
}

/** The default models with `--model` and `--effort` applied on top. */
function modelsFrom(models: string[] = [], efforts: string[] = []): Models {
  const withModels = parseAssignments("--model", models).reduce(function setModel(
    acc,
    [role, model],
  ): Models {
    return { ...acc, [role]: { ...acc[role], model } };
  }, ROLE_MODELS);
  return parseAssignments("--effort", efforts).reduce(function setEffort(
    acc,
    [role, effort],
  ): Models {
    assert.ok(isEffort(effort), `--effort ${role}=${effort}: use one of ${EFFORTS.join(", ")}`);
    return { ...acc, [role]: { ...acc[role], effort } };
  }, withModels);
}

/** The roles mapped to the repository's own agents by `--agent role=name`. */
function agentsFrom(assignments: string[] = []): RoleAgents {
  return Object.fromEntries(
    parseAssignments("--agent", assignments).map(function checked([role, name]) {
      assert.ok(AGENT_NAME_PATTERN.test(name), `--agent ${role}=${name}: invalid agent name`);
      return [role, name];
    }),
  );
}

/** Tells whether `value` names a pipeline phase. */
function isPhase(value: string): value is Phase {
  return (PHASES as readonly string[]).includes(value);
}

/**
 * Turns command-line arguments into the conductor's options. The first positional is the slug;
 * the rest, joined, is the ticket, which defaults to the slug.
 * @throws when the slug is missing or invalid, or an option is unknown or out of range.
 */
export function parseArgs(argv: string[]): Options {
  const { values, positionals } = parseCommandLine({
    args: argv,
    allowPositionals: true,
    options: {
      kind: { type: "string", default: "claude" },
      from: { type: "string", default: "investigate" },
      rounds: { type: "string", default: "3" },
      verify: { type: "string", default: "local" },
      model: { type: "string", multiple: true },
      effort: { type: "string", multiple: true },
      parallel: { type: "string", default: "3" },
      publish: { type: "boolean", default: false },
      agent: { type: "string", multiple: true },
    },
  });
  const [slug, ...ticket] = positionals;
  const rounds = Number(values.rounds);
  const parallel = Number(values.parallel);
  assert.ok(slug, "a slug is required");
  assert.ok(SLUG_PATTERN.test(slug), `invalid slug "${slug}": use letters, digits, . _ -`);
  assert.ok(isKind(values.kind), `--kind must be one of ${Object.keys(KINDS).join(", ")}`);
  assert.ok(isPhase(values.from), `--from must be one of ${PHASES.join(", ")}`);
  assert.ok(Number.isInteger(rounds) && rounds > 0, "--rounds must be a positive integer");
  assert.ok(Number.isInteger(parallel) && parallel > 0, "--parallel must be a positive integer");
  const agents = agentsFrom(values.agent);
  assert.ok(
    values.kind === "claude" || Object.keys(agents).length === 0,
    "--agent needs --kind claude: OpenCode's TUI cannot start a chosen agent",
  );
  return {
    slug,
    ticket: ticket.join(" ") || slug,
    kind: values.kind,
    from: values.from,
    rounds,
    verify: values.verify,
    models: modelsFrom(values.model, values.effort),
    parallel,
    publish: values.publish,
    agents,
  };
}

/** The herdr agent name for a role on a slug: lowercase, at most 32 characters, role first. */
export function agentName(slug: string, role: Role): string {
  const safeSlug = slug.toLowerCase().replaceAll(/[^a-z0-9_-]/g, "-");
  return `${role}-${safeSlug}`.slice(0, NAME_MAX);
}

/**
 * The herdr workspace name for a run: the repository, then the slug (`paxis-zero | issue-197`).
 * The repository is the work root's folder, the main checkout's name, so worktrees share it.
 */
export function workspaceLabel(workDir: string, slug: string): string {
  return `${basename(workDir)} | ${slug}`;
}

/** The workflow command a phase sends to its role. */
export function commandFor(phase: Phase, { slug, ticket, verify }: Options): string {
  switch (phase) {
    case "investigate":
      return `/investigate ${ticket}`;
    case "plan":
      return `/plan ${slug}`;
    case "implement":
      return `/implement ${slug}`;
    case "verify":
      return `/verify ${verify} ${slug}`;
    case "inspect":
      return "/inspect";
  }
}

/** The workflow commands a repository could also define, by name. */
export const WORKFLOW_COMMANDS = [
  "investigate",
  "plan",
  "implement",
  "verify",
  "inspect",
  "publish",
] as const;

/**
 * The message that runs a workflow command. When the repository has its own command or skill by
 * that name, which would run instead, the role is told to follow the catalog's command file.
 */
export function commandMessage(command: string, clashes: Clashes | null): string {
  const [slashName = "", ...args] = command.split(" ");
  const name = slashName.slice(1);
  if (!clashes?.names.includes(name)) return command;
  const file = join(clashes.commandsDir, `${name}.md`);
  const given = args.length ? `"${args.join(" ")}"` : "nothing";
  return `Run the workflow command in ${file}, not this repository's own /${name}: read that file and follow it, with ${given} as its arguments ($ARGUMENTS).`;
}

/** The subagents each role's command starts, which a mapped agent must be allowed to start. */
const ROLE_SUBAGENTS: Record<Role, string[]> = {
  po: [],
  lead: [],
  dev: ["Machop"],
  verifier: ["Ditto"],
  reviewer: ["Mewtwo"],
};

/** The tools every workflow command uses. */
const BASE_TOOLS = ["Read", "Write", "Edit", "Bash"];

/** The value of a field in a Markdown file's frontmatter: inline, or a list under it. */
function frontmatterField(text: string, field: string): string | null {
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
  const match = new RegExp(`^${field}:(.*)((?:\\n\\s+-.*)*)`, "m").exec(frontmatter);
  if (!match) return null;
  const listed = (match[2] ?? "").split("\n").map(function item(line) {
    return line.replace(/^\s*-\s*/, "").trim();
  });
  return [match[1]?.trim() ?? "", ...listed].filter(Boolean).join(", ");
}

/** A tools field split into its tools, keeping `Agent(a, b)` whole. */
function splitTools(field: string): string[] {
  return (field.match(/[^,(]+(?:\([^)]*\))?/g) ?? []).map(function trimmed(tool) {
    return tool.trim();
  });
}

/** The subagents a tools list lets an agent start: null for any, an empty list for none. */
function allowedSubagents(tools: string[]): string[] | null {
  const spawner = tools.find(function startsAgents(tool) {
    return /^(Agent|Task)(\(|$)/.test(tool);
  });
  if (!spawner) return [];
  if (!spawner.includes("(")) return null;
  return splitTools(spawner.slice(spawner.indexOf("(") + 1, -1));
}

/**
 * What keeps a repository agent from running a role's workflow command: a missing definition, or a
 * `tools:` line without a tool or a subagent the command needs. An agent without `tools:` has all.
 */
export function agentProblems(role: Role, agent: string, definition: string | null): string[] {
  if (definition === null) return [`${role}: no agent named ${agent}`];
  const field = frontmatterField(definition, "tools");
  if (field === null) return [];
  const tools = splitTools(field);
  const subagents = allowedSubagents(tools);
  const missing = [
    ...BASE_TOOLS.filter(function lacks(tool) {
      return !tools.includes(tool);
    }),
    ...(subagents === null
      ? []
      : ROLE_SUBAGENTS[role].filter(function lacks(name) {
          return !subagents.includes(name);
        })),
  ];
  return missing.length
    ? [`${role}: ${agent} cannot use ${missing.join(", ")}, which its command needs`]
    : [];
}

/** One verdict word with its meaning, as the brief lists it. */
function describeVerdict([word, meaning]: [string, string]): string {
  return `${word} if ${meaning}`;
}

/**
 * The one-line message a role reads before each command: who it is, the slug, and how to report
 * that the command is done (a verdict line in `doneFile`). A role that can split also learns the
 * sub-issues file; a lane's role learns it works in a fresh worktree.
 */
export function roleBrief(role: Role, slug: string, doneFile: string, lane = false): string {
  const { title, verdicts } = ROLES[role];
  const subtasksFile = join(dirname(doneFile), SUBTASKS_FILE);
  return [
    `You are the ${title} in a swarm pipeline for ${slug}; a script drives it and my next message is the workflow command to run.`,
    `The work dir slug is ${slug}: always use exactly that slug.`,
    ...(lane
      ? [
          "You work in a git worktree made for this sub-issue, on its own branch: install the project's dependencies first if they are missing.",
        ]
      : []),
    "Stop and ask the user wherever the command says to; they answer in this tab.",
    `When the command is completely finished, and only then, write one line as the whole content of ${doneFile}: the verdict word first, then a reason in under 15 words (e.g. "FAIL V2, V5: login redirect loops").`,
    `Verdicts: ${Object.entries(verdicts).map(describeVerdict).join("; ")}.`,
    ...("SPLIT" in verdicts
      ? [
          `Before you write SPLIT, write ${subtasksFile} as a JSON array in the order to do them, one entry per sub-issue: {"slug": "<its work dir slug>", "after": [<slugs it needs merged first>]}.`,
        ]
      : []),
    "Never write that file before you are done or while you wait for the user, and never start the next workflow command yourself.",
    "Reply only with OK now.",
  ].join(" ");
}

/**
 * Reads a done file: the first word of its first line is the verdict, uppercased and stripped of
 * punctuation; the rest of that line, up to 200 characters, is the reason.
 * @returns null when the file is missing or holds no word.
 */
export function parseVerdict(text: string | null): Verdict | null {
  const [firstLine = ""] = (text ?? "").trim().split("\n");
  const [, word = "", rest = ""] = firstLine.trim().match(/^(\S*)\s*(.*)$/) ?? [];
  const verdict = word.replaceAll(/^[^A-Za-z]+|[^A-Za-z]+$/g, "").toUpperCase();
  const reason = rest
    .replace(/^[\s:—–*-]+/, "")
    .trim()
    .slice(0, REASON_MAX);
  return verdict ? { verdict, reason } : null;
}

/** The outcome that ends the pipeline at `phase` with the role's verdict. */
function endAt(status: Status, phase: Phase, { verdict, reason }: Verdict): Outcome {
  return { status, phase, verdict, reason };
}

/** The status for a verdict that is neither a pass nor a retry. */
function statusOf({ verdict }: Verdict): Status {
  return verdict === "BLOCKED" ? "blocked" : "stopped";
}

/**
 * Runs one phase. A phase with a retry verdict loops: on a retry the developer fixes it and the
 * phase runs again, up to `rounds` times. Nits loop the same way, but nits left after the last
 * round pass.
 * @returns null when the phase passes, or the outcome that ends the pipeline.
 */
async function runPhase(
  phase: Phase,
  options: Options,
  conductor: Conductor,
  round = 1,
): Promise<Outcome | null> {
  const { role, pass, retry, polish, split } = STAGES[phase];
  if (retry) conductor.log(`${phase}: round ${round} of ${options.rounds}`);
  const result = await conductor.step(role, commandFor(phase, options));
  if (result.verdict === pass) return null;
  if (split && result.verdict === split) return endAt("split", phase, result);
  const nits = polish !== undefined && result.verdict === polish;
  if (result.verdict !== retry && !nits) return endAt(statusOf(result), phase, result);
  if (round === options.rounds && nits) {
    conductor.log(`${phase}: nits left after the last round; they do not block the change`);
    return null;
  }
  if (round === options.rounds) return endAt("exhausted", phase, result);
  const fix = await conductor.step(STAGES.implement.role, commandFor("implement", options));
  if (fix.verdict !== STAGES.implement.pass) return endAt("stopped", "implement", fix);
  return runPhase(phase, options, conductor, round + 1);
}

/** Runs `phases` in order and stops at the first one that ends the pipeline. */
async function runPhases(
  [phase, ...rest]: readonly Phase[],
  options: Options,
  conductor: Conductor,
): Promise<Outcome> {
  if (!phase) return { status: "ready", phase: "publish" };
  const outcome = await runPhase(phase, options, conductor);
  return outcome ?? runPhases(rest, options, conductor);
}

/**
 * Runs the pipeline from `options.from` to the end, or until a phase stops it. `conductor.step`
 * runs one workflow command in a role's tab and resolves with that role's verdict.
 */
export function runPipeline(options: Options, conductor: Conductor): Promise<Outcome> {
  return runPhases(PHASES.slice(PHASES.indexOf(options.from)), options, conductor);
}

/** A phase's last verdict in a slug's swarm dir, when its role wrote it, and the command it got. */
export interface PhaseRecord {
  verdict: string;
  at: number;
  command?: string;
}

/** The last record of each phase a lane's resume depends on: its plan, then its three loops. */
export type LaneRecords = Partial<Record<"plan" | "implement" | "verify" | "inspect", PhaseRecord>>;

/** The phases whose records decide where a lane resumes. */
export const LANE_RECORDS = ["plan", "implement", "verify", "inspect"] as const;

/** Tells whether a review verdict sends the change back to the developer: findings or nits. */
function hasReviewFindings(verdict: string): boolean {
  return verdict === STAGES.inspect.retry || verdict === STAGES.inspect.polish;
}

/** Where a lane goes after review: done on a clean review, back to the developer on findings. */
function afterReview({ verdict }: PhaseRecord): Phase | "publish" {
  if (verdict === STAGES.inspect.pass) return "publish";
  if (hasReviewFindings(verdict)) return "implement";
  return "inspect";
}

/** Where a lane goes when its last verify came after its last fix. */
function afterVerify(verify: PhaseRecord, inspect: PhaseRecord | undefined): Phase | "publish" {
  if (verify.verdict === STAGES.verify.retry) return "implement";
  if (verify.verdict !== STAGES.verify.pass) return "verify";
  if (!inspect || inspect.at < verify.at) return "inspect";
  return afterReview(inspect);
}

/**
 * Where a lane whose last fix came after its last verify goes. The pipeline verifies once, then
 * loops review and fixes without verifying again, so a pass followed by review findings and their
 * fix still counts; any other fix needs a new verify.
 */
function afterFix(
  fix: PhaseRecord,
  verify: PhaseRecord,
  inspect: PhaseRecord | undefined,
): Phase | "publish" {
  if (verify.verdict !== STAGES.verify.pass || !inspect || inspect.at < verify.at) return "verify";
  if (inspect.at > fix.at) return afterReview(inspect);
  return hasReviewFindings(inspect.verdict) ? "inspect" : "verify";
}

/**
 * Where a rerun picks a lane up, following the pipeline's order: implement, then verify until it
 * passes, then review and fixes until review is clean. A plan approved after the last fix means new
 * work, so implement; findings newer than the last fix go back to implement; a pass against another
 * verify command than `verifyCommand` is verified again. `publish` when nothing is left.
 */
export function resumePhase(
  { plan, implement, verify, inspect }: LaneRecords,
  verifyCommand: string,
): Phase | "publish" {
  if (!implement || implement.verdict !== STAGES.implement.pass) return "implement";
  if (plan && plan.at > implement.at) return "implement";
  if (!verify) return "verify";
  const next =
    verify.at > implement.at ? afterVerify(verify, inspect) : afterFix(implement, verify, inspect);
  const verifiedElsewhere = verify.command !== undefined && verify.command !== verifyCommand;
  return verifiedElsewhere && (next === "inspect" || next === "publish") ? "verify" : next;
}

/** The last verdict of each phase's role in a slug's swarm dir, with its time and command. */
export async function phaseRecords(
  files: Files,
  workDir: string,
  slug: string,
  phases: readonly Phase[],
): Promise<Partial<Record<Phase, PhaseRecord>>> {
  const entries = await Promise.all(
    phases.map(async function recordOf(phase): Promise<[Phase, PhaseRecord][]> {
      const base = join(workDir, slug, "swarm", STAGES[phase].role);
      const [text, at, command] = await Promise.all([
        files.read(`${base}.done`),
        files.modified(`${base}.done`),
        files.read(`${base}.sent`),
      ]);
      const verdict = parseVerdict(text)?.verdict;
      if (!verdict || at === null) return [];
      return [[phase, command === null ? { verdict, at } : { verdict, at, command }]];
    }),
  );
  return Object.fromEntries(entries.flat());
}

/** The verdict of a change the conductor published. */
export const PUBLISHED = "PUBLISHED";

/**
 * Publishes a verified and reviewed change: sends `/publish <slug>` to the developer, who commits,
 * pushes, and opens the PR. Only for a run started with `--publish`, which is the user's yes.
 */
export async function publishChange(conductor: Conductor, slug: string): Promise<Outcome> {
  const result = await conductor.step(STAGES.implement.role, `/publish ${slug}`);
  if (result.verdict === STAGES.implement.pass)
    return { status: "ready", phase: "publish", verdict: PUBLISHED, reason: result.reason };
  return { status: "stopped", phase: "publish", verdict: result.verdict, reason: result.reason };
}

/** A ready outcome published when the run has `--publish`; any other outcome as it is. */
export function finish(outcome: Outcome, options: Options, conductor: Conductor): Promise<Outcome> {
  if (outcome.status !== "ready" || !options.publish) return Promise.resolve(outcome);
  return publishChange(conductor, options.slug);
}

/**
 * What the user reads at the end: what happened, why, and the command that resumes (for a lane,
 * the parent run's).
 */
export function summary(
  outcome: Outcome,
  slug: string,
  resume = `swarm ${slug} --from ${outcome.phase}`,
): string {
  const said = outcome.reason ? `${outcome.verdict}: ${outcome.reason}` : outcome.verdict;
  if (outcome.status === "ready" && outcome.verdict === PUBLISHED)
    return `${slug} is published${outcome.reason ? `: ${outcome.reason}` : "."}`;
  if (outcome.phase === "publish" && outcome.status === "stopped")
    return `publish stopped with ${said}. See the dev tab, then run /publish ${slug} there.`;
  switch (outcome.status) {
    case "ready":
      return `${slug} is verified and reviewed: run /publish ${slug} in the dev tab.`;
    case "blocked":
      return `${outcome.phase} is ${said}. Fix the environment in the verifier tab, then: ${resume}`;
    case "exhausted":
      return `${outcome.phase} still says ${said} after the last round. Take over, then: ${resume}`;
    case "stopped":
      return `${outcome.phase} stopped with ${said}. See its tab, then: ${resume}`;
    case "split":
      return `${slug} is split into sub-issues (${outcome.reason || "see the plan"}).`;
  }
}

/** Parses JSON, or returns null when the text is not JSON. */
function parseJson(
  text: string,
): { result?: unknown; error?: { code?: string; message?: string } } | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Builds a HerdrError from herdr's JSON error output, or from `fallback` without one. */
function herdrErrorFrom(output: string, fallback: string): HerdrError {
  const error = parseJson(output)?.error;
  return new HerdrError(
    error?.code ?? "herdr_failed",
    error?.message ?? (output.trim() || fallback),
  );
}

/** Rethrows a failed herdr process as a HerdrError; herdr prints its JSON error on stderr. */
function rethrowAsHerdrError(failure: unknown): never {
  const { stderr = "", message = String(failure) } = failure as {
    stderr?: string;
    message?: string;
  };
  throw herdrErrorFrom(stderr, message);
}

/** Runs the herdr CLI and resolves with the `result` of its JSON response. */
async function herdrCli<T>(args: string[]): Promise<T> {
  const { stdout } = await execFileAsync("herdr", args, {
    encoding: "utf8",
  }).catch(rethrowAsHerdrError);
  const response = parseJson(stdout);
  if (response?.error) throw herdrErrorFrom(stdout, "herdr failed");
  return (response?.result ?? {}) as T;
}

/** Reads a text file, or resolves with null when it does not exist. */
async function readIfExists(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Writes a text file. */
async function writeText(file: string, text: string): Promise<void> {
  await writeFile(file, text);
}

/** When a file was last written, in milliseconds, or null when it does not exist. */
async function modifiedAt(file: string): Promise<number | null> {
  try {
    return (await stat(file)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Deletes a file; a missing file is not an error. */
async function removeFile(file: string): Promise<void> {
  await rm(file, { force: true });
}

/** Creates a directory and its parents. */
async function makeDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

/** Prints a conductor line. */
function printLine(message: string): void {
  console.log(`[swarm] ${message}`);
}

const NODE_DEPS: Deps = {
  herdr: herdrCli,
  files: {
    read: readIfExists,
    write: writeText,
    modified: modifiedAt,
    remove: removeFile,
    mkdir: makeDir,
  },
  sleep,
  log: printLine,
};

/** The file a role writes its verdict line to, in the swarm dir of the slug it works on. */
function doneFile({ workDir }: Session, slug: string, role: Role): string {
  return join(workDir, slug, "swarm", `${role}.done`);
}

/** The file that records the last command sent to a role, so a rerun can tell it is still on it. */
function sentFile({ workDir }: Session, slug: string, role: Role): string {
  return join(workDir, slug, "swarm", `${role}.sent`);
}

/** The workspace a session's tabs live in: its own run's, or its parent's for a lane. */
function sessionWorkspace({ workDir, slug, parent }: Session): string {
  return workspaceLabel(workDir, parent ?? slug);
}

/** A role's tab label: the role, plus the slug in a lane (`dev issue-200`). */
function tabLabel({ slug, parent }: Session, role: Role): string {
  return parent ? `${role} ${slug}` : role;
}

/** How a role's agent starts in this session: its kind's arguments and tab variables for its model. */
function launchFor(session: Session, role: Role): Launch {
  return KINDS[session.kind].launch(session.models[role], session.agents[role]);
}

/**
 * The native arguments that start a role's agent: its session name, model, effort, and agent, plus
 * read access to the catalog's command files when the role must follow one of them.
 */
function agentArgs(session: Session, role: Role): string[] {
  const { nameFlag, readDirFlag } = KINDS[session.kind];
  const name = agentName(session.slug, role);
  const reads = readDirFlag && session.clashes?.names.length;
  return [
    ...(nameFlag ? [nameFlag, name] : []),
    ...launchFor(session, role).args,
    ...(reads ? [readDirFlag, session.clashes?.commandsDir ?? ""] : []),
  ];
}

/** The variables a role's tab gets: the inherited ones, then those its launch needs. */
function tabEnv(session: Session, role: Role): Record<string, string> {
  return { ...session.env, ...launchFor(session, role).env };
}

/** A model choice for the log: `opus · high`. */
function describeChoice({ model, effort }: ModelChoice): string {
  return `${model} · ${effort}`;
}

/** One herdr flag: `["--cwd", "/repo"]`, or `["--no-focus"]` for a `true` switch. */
function toFlag([key, value]: [string, string | true]): string[] {
  const flag = `--${key.replaceAll(/[A-Z]/g, "-$&").toLowerCase()}`;
  return value === true ? [flag] : [flag, value];
}

/** herdr flags from named options: `{ cwd: "/repo", noFocus: true }` → `--cwd /repo --no-focus`. */
function flags(options: Record<string, string | true>): string[] {
  return Object.entries(options).flatMap(toFlag);
}

/** One `--env NAME=value` pair. */
function toEnvFlag([name, value]: [string, string]): string[] {
  return ["--env", `${name}=${value}`];
}

/** The `--env` flags that give a new tab the conductor's inherited variables. */
function envFlags(env: Record<string, string>): string[] {
  return Object.entries(env).flatMap(toEnvFlag);
}

/** Tells whether an environment entry has a value. */
function isSet([, value]: [string, string | undefined]): value is string {
  return Boolean(value);
}

/** The variables in `INHERITED_ENV` that are set in `env`, for the tabs the conductor opens. */
export function inheritedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const entries = INHERITED_ENV.map(function entryOf(name): [string, string | undefined] {
    return [name, env[name]];
  });
  return Object.fromEntries(entries.filter(isSet));
}

/** Tells whether `error` is a HerdrError with one of `codes`. */
function isHerdrError(error: unknown, ...codes: string[]): error is HerdrError {
  return error instanceof HerdrError && codes.includes(error.code);
}

/** Shows a herdr notification. Never throws: a missed notification must not stop the pipeline. */
async function notify(session: Session, title: string, body: string): Promise<void> {
  try {
    await session.herdr(["notification", "show", title, ...flags({ body, sound: "request" })]);
  } catch {
    session.log(`notification failed: ${title}`);
  }
}

/** Tells the user a role is waiting for them, by notification and in the log. */
async function callUser(session: Session, role: Role, why: string): Promise<void> {
  const name = agentName(session.slug, role);
  await notify(session, `${name} needs you`, `Answer it in the ${role} tab.`);
  session.log(`${name} ${why}: answer it in the ${role} tab`);
}

/**
 * Submits a message and waits for the agent to reach one of `until` (by default, to settle). A
 * stalled submission or a timeout settles later, so it is not an error. herdr refuses a message to
 * an agent stopped at a prompt before sending anything, so the user is called and the message sent
 * again once the prompt is answered.
 */
async function submit(
  session: Session,
  role: Role,
  text: string,
  until: string[] = [],
): Promise<void> {
  const name = agentName(session.slug, role);
  try {
    await session.herdr(["agent", "prompt", name, text, "--wait", ...until]);
  } catch (error) {
    if (isHerdrError(error, "agent_blocked")) {
      await callUser(session, role, "is asking for approval");
      await session.herdr(["agent", "wait", name, ...UNBLOCKED]);
      return submit(session, role, text, until);
    }
    if (!isHerdrError(error, ...SETTLED_ERRORS)) throw error;
  }
}

/**
 * Starts a role's agent in `pane`. A fresh tab's shell may not be at its prompt yet, so other
 * errors are retried a few times. An agent that stops at startup (a trust prompt) waits for the
 * user.
 */
async function startAgent(session: Session, role: Role, pane: string, attempt = 1): Promise<void> {
  const name = agentName(session.slug, role);
  try {
    await session.herdr([
      "agent",
      "start",
      name,
      ...flags({ kind: session.kind, pane, timeout: START_TIMEOUT_MS }),
      "--",
      ...agentArgs(session, role),
    ]);
  } catch (error) {
    if (isHerdrError(error, "agent_not_ready")) {
      await callUser(session, role, "is waiting for you while starting up");
      await session.herdr(["agent", "wait", name, "--until", "idle", "--until", "done"]);
      return;
    }
    if (isHerdrError(error, "agent_name_taken") || attempt >= START_ATTEMPTS) throw error;
    await session.sleep(START_RETRY_MS);
    await startAgent(session, role, pane, attempt + 1);
  }
}

/** The names of the agents herdr is running. */
async function runningAgents(session: Session): Promise<Set<string>> {
  const { agents = [] } = await session.herdr<AgentList>(["agent", "list"]);
  return new Set(
    agents.flatMap(function nameOf(agent) {
      return agent.name ? [agent.name] : [];
    }),
  );
}

/**
 * Opens a tab for a role and resolves with its pane: in the session's workspace if it exists, else
 * in a new workspace whose first tab is this role's.
 */
async function openPane(session: Session, role: Role): Promise<string> {
  const label = sessionWorkspace(session);
  const tab = tabLabel(session, role);
  const env = envFlags(tabEnv(session, role));
  const { workspaces = [] } = await session.herdr<WorkspaceList>(["workspace", "list"]);
  const existing = workspaces.find(function hasLabel(ws) {
    return ws.label === label;
  });
  if (existing) {
    const created = await session.herdr<CreatedTab>([
      "tab",
      "create",
      ...flags({ workspace: existing.workspace_id, cwd: session.repo, label: tab, noFocus: true }),
      ...env,
    ]);
    return created.root_pane.pane_id;
  }
  const created = await session.herdr<CreatedWorkspace>([
    "workspace",
    "create",
    ...flags({ cwd: session.repo, label, noFocus: true }),
    ...env,
  ]);
  await session.herdr(["tab", "rename", created.tab.tab_id, tab]);
  return created.root_pane.pane_id;
}

/** Starts a role's agent in a new tab, unless it is already running. */
async function ensureAgent(session: Session, role: Role): Promise<boolean> {
  const name = agentName(session.slug, role);
  if ((await runningAgents(session)).has(name)) return true;
  const pane = await openPane(session, role);
  const agent = session.agents[role];
  const as = agent ? `, as ${agent}` : "";
  session.log(`starting ${name} (${session.kind}, ${describeChoice(session.models[role])}${as})`);
  session.run.started.add(name);
  await startAgent(session, role, pane);
  return false;
}

/**
 * Tells whether a role is still on `command` from the last run, so it is waited for instead of
 * cleared and sent it again. Only at this run's first command, only for an agent this run did not
 * start, and only when the agent is busy with that command: it was sent last, it has no verdict,
 * and herdr sees it working or asking for approval.
 */
async function isStillOn(
  session: Session,
  role: Role,
  command: string,
  files: { sent: string; done: string },
): Promise<boolean> {
  const name = agentName(session.slug, role);
  if (session.run.commanded || session.run.started.has(name)) return false;
  const [sent, done] = await Promise.all([
    session.files.read(files.sent),
    session.files.read(files.done),
  ]);
  if (sent !== command || done !== null) return false;
  const { agent } = await session.herdr<AgentInfo>(["agent", "get", name]);
  return BUSY_STATUSES.includes(agent?.agent_status ?? "");
}

/**
 * Logs the roles whose agents run already; they keep the model and account they started with.
 * Every other role starts in its own tab the first time it gets a command.
 */
async function setup(session: Session): Promise<void> {
  const running = await runningAgents(session);
  const reused = (Object.keys(ROLES) as Role[]).filter(function isRunning(role) {
    return running.has(agentName(session.slug, role));
  });
  if (reused.length) session.log(`reusing ${reused.join(", ")}: they keep their model and account`);
}

/**
 * Waits until the role writes its verdict. Each time it settles without one, it is waiting for the
 * user: call them and wait for their answer.
 */
async function awaitVerdict(session: Session, role: Role, file: string): Promise<Verdict> {
  const name = agentName(session.slug, role);
  await session.herdr(["agent", "wait", name]);
  const result = parseVerdict(await session.files.read(file));
  if (result) {
    session.log(`${name} → ${result.verdict}${result.reason ? ` (${result.reason})` : ""}`);
    return result;
  }
  const { agent } = await session.herdr<AgentInfo>(["agent", "get", name]);
  await callUser(
    session,
    role,
    agent?.agent_status === "blocked" ? "is asking for approval" : "is waiting for you",
  );
  await session.herdr(["agent", "wait", name, "--until", "working"]);
  return awaitVerdict(session, role, file);
}

/**
 * Runs one workflow command in a role's tab: starts the role if needed, a new session if the role
 * is fresh, its brief, the command, then its verdict. `slug` is the work the command is about,
 * which differs from the session's when the lead plans a sub-issue. The command is recorded in
 * `<role>.sent` once the agent took it up; a role still on it from the last run is only waited for.
 */
async function step(
  session: Session,
  role: Role,
  command: string,
  slug = session.slug,
): Promise<Verdict> {
  await ensureAgent(session, role);
  const name = agentName(session.slug, role);
  const file = doneFile(session, slug, role);
  const sent = sentFile(session, slug, role);
  await session.files.mkdir(dirname(file));
  const stillOn = await isStillOn(session, role, command, { sent, done: file });
  session.run.commanded = true;
  if (stillOn) {
    session.log(`${name} is still on ${command} from the last run: waiting for it`);
    return awaitVerdict(session, role, file);
  }
  await Promise.all([session.files.remove(file), session.files.remove(sent)]);
  if (ROLES[role].fresh) {
    await session.herdr(["agent", "prompt", name, KINDS[session.kind].newSession]);
    await session.sleep(NEW_SESSION_SETTLE_MS);
  }
  await submit(session, role, roleBrief(role, slug, file, Boolean(session.parent)));
  const message = commandMessage(command, session.clashes);
  const via = message === command ? "" : " (from the catalog's file: the repository has its own)";
  session.log(`${name} ← ${command}${via}`);
  await submit(session, role, message, STARTED);
  await session.files.write(sent, command);
  return awaitVerdict(session, role, file);
}

/**
 * The conductor that drives roles through herdr. `deps` replaces the Node-backed herdr CLI, file
 * system, timer, and log (tests pass fakes).
 */
export function createHerdrConductor(context: Context, deps: Partial<Deps> = {}): HerdrConductor {
  const session: Session = {
    ...NODE_DEPS,
    ...deps,
    ...context,
    env: context.env ?? {},
    models: context.models ?? ROLE_MODELS,
    agents: context.agents ?? {},
    clashes: context.clashes ?? null,
    run: { started: new Set(), commanded: false },
  };
  return {
    setup() {
      return setup(session);
    },
    async ensure(role: Role) {
      await ensureAgent(session, role);
    },
    step(role: Role, command: string, slug?: string) {
      return step(session, role, command, slug);
    },
    notify(title: string, body: string) {
      return notify(session, title, body);
    },
    log(message: string) {
      session.log(message);
    },
  };
}

/** Runs git and resolves with its trimmed output. */
async function git(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { encoding: "utf8" });
  return stdout.trim();
}

/** Runs git in `cwd` and resolves with its trimmed output. */
const gitIn: Git = function gitIn(cwd, ...args) {
  return git("-C", cwd, ...args);
};

/** The work root the workflow commands use: `~/.agents/work/<main checkout's folder name>`. */
async function workRoot(): Promise<string> {
  const commonDir = await git("rev-parse", "--path-format=absolute", "--git-common-dir");
  const mainCheckout = basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
  return join(homedir(), ".agents", "work", basename(mainCheckout));
}

/** Parses the command line, or prints the usage and resolves with null. */
function optionsOrUsage(argv: string[]): Options | null {
  try {
    return parseArgs(argv);
  } catch (error) {
    console.error(`swarm: ${(error as Error).message}\n${USAGE}`);
    return null;
  }
}

/** The checkout's root and its work root, or null outside a git checkout. */
async function repoPaths(): Promise<[repo: string, workDir: string] | null> {
  try {
    return await Promise.all([git("rev-parse", "--show-toplevel"), workRoot()]);
  } catch {
    console.error("swarm: run it from the repository's checkout.");
    return null;
  }
}

/** `NAME=value` pairs for the log. */
function describeEnv(env: Record<string, string>): string {
  return Object.entries(env)
    .map(function pair([name, value]) {
      return `${name}=${value}`;
    })
    .join(", ");
}

/** The sub-issue list of a split, in plain words: `issue-200, issue-201 after issue-200`. */
function describeSubtasks(subtasks: Subtask[]): string {
  return subtasks
    .map(function describe({ slug, after }) {
      return after.length ? `${slug} after ${after.join(" and ")}` : slug;
    })
    .join(", ");
}

/** Tells whether a sub-issue's plan is approved already, so planning it again would only ask again. */
async function planApproved(workDir: string, slug: string): Promise<boolean> {
  const plan = await readIfExists(join(workDir, slug, "plan.md"));
  return /^Status: approved\s*$/m.test(plan ?? "");
}

/**
 * Plans every sub-issue up front in the lead's tab, so the user approves all plans in one sitting.
 * @returns null when every plan is approved, or the outcome that stops the run.
 */
async function planSubtasks(
  conductor: Conductor,
  [subtask, ...rest]: Subtask[],
  workDir: string,
): Promise<Outcome | null> {
  if (!subtask) return null;
  if (await planApproved(workDir, subtask.slug)) {
    conductor.log(`${subtask.slug}: its plan is approved already`);
    return planSubtasks(conductor, rest, workDir);
  }
  const result = await conductor.step("lead", `/plan ${subtask.slug}`, subtask.slug);
  if (result.verdict !== STAGES.plan.pass)
    return {
      status: "stopped",
      phase: "plan",
      verdict: result.verdict,
      reason: `${subtask.slug}: ${result.reason || "no reason given"}`,
    };
  return planSubtasks(conductor, rest, workDir);
}

/** Runs tasks one at a time, in the order they arrive. */
function createQueue() {
  const state: { tail: Promise<unknown> } = { tail: Promise.resolve() };
  return function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = state.tail.then(task);
    state.tail = run.catch(function keepGoing() {});
    return run;
  };
}

/** What a split run shares with its lanes. `deps` and `git` replace Node's (tests pass fakes). */
export interface SplitContext {
  options: Options;
  repo: string;
  workDir: string;
  env: Record<string, string>;
  umbrella: Conductor & Pick<HerdrConductor, "notify">;
  clashes?: Clashes | null;
  deps?: Partial<Deps>;
  git?: Git;
}

/** A lane ready to run: its conductor and the phase it resumes at. */
interface PreparedLane {
  conductor: HerdrConductor;
  from: Phase | "publish";
}

/** The command that resumes a lane: its parent run's, which finds each lane's place again. */
function laneResume(options: Options): string {
  return `swarm ${options.slug} --from implement`;
}

/**
 * Lanes backed by git worktrees and herdr tabs. One lane at a time prepares (its worktree, where it
 * resumes, its first tabs), so lanes starting together cannot both create the run's workspace, and
 * each reads its verdict files just before it runs.
 */
export function createLanes(context: SplitContext): Lanes {
  const { options, repo, workDir, env, umbrella } = context;
  const deps: Deps = { ...NODE_DEPS, ...context.deps };
  const git = context.git ?? gitIn;
  const exclusive = createQueue();
  const label = workspaceLabel(workDir, options.slug);
  const replanned = PHASES.indexOf(options.from) <= PHASES.indexOf("plan");

  function laneOptions(slug: string): Options {
    return { ...options, slug, ticket: slug };
  }

  async function prepare(subtask: Subtask, base: string | null): Promise<PreparedLane> {
    const fresh = replanned || !(await hasWorktree(git, repo, subtask.slug));
    const path = await ensureWorktree(git, repo, subtask.slug, base);
    const conductor = createHerdrConductor(
      {
        slug: subtask.slug,
        repo: path,
        workDir,
        kind: options.kind,
        env,
        models: options.models,
        agents: options.agents,
        clashes: context.clashes ?? null,
        parent: options.slug,
      },
      deps,
    );
    await conductor.setup();
    const records = await phaseRecords(deps.files, workDir, subtask.slug, LANE_RECORDS);
    const verifyCommand = commandFor("verify", laneOptions(subtask.slug));
    const from = fresh ? "implement" : resumePhase(records, verifyCommand);
    await conductor.ensure(STAGES.implement.role);
    if (from !== "publish") await conductor.ensure(STAGES[from].role);
    return { conductor, from };
  }

  async function ready(conductor: HerdrConductor, slug: string): Promise<Outcome> {
    await conductor.notify(
      `${label}: ${slug} ready`,
      `Run /publish ${slug} in the "dev ${slug}" tab (branch ${laneBranch(slug)}).`,
    );
    return { status: "ready", phase: "publish" };
  }

  async function awaitPublish(subtask: Subtask): Promise<string> {
    const branch = await publishedBranch(git, repo, subtask.slug);
    if (branch) return branch;
    await deps.sleep(PUBLISH_POLL_MS);
    return awaitPublish(subtask);
  }

  return {
    published(subtask) {
      return publishedBranch(git, repo, subtask.slug);
    },
    async run(subtask, base) {
      const { conductor, from } = await exclusive(function prepareLane() {
        return prepare(subtask, base);
      });
      const lane = laneOptions(subtask.slug);
      if (from === "publish")
        conductor.log(`${subtask.slug}: verified and reviewed in an earlier run`);
      if (from !== "implement" && from !== "publish")
        conductor.log(`${subtask.slug}: resuming at ${from}`);
      const reviewed =
        from === "publish"
          ? ({ status: "ready", phase: "publish" } as const)
          : await runPipeline({ ...lane, from }, conductor);
      const outcome = await finish(reviewed, lane, conductor);
      conductor.log(summary(outcome, subtask.slug, laneResume(options)));
      if (outcome.status === "ready" && outcome.verdict !== PUBLISHED)
        return ready(conductor, subtask.slug);
      return outcome;
    },
    awaitPublish,
    log(message) {
      umbrella.log(message);
    },
  };
}

/** One line per sub-issue for the final summary: published, ready to publish, or why it stopped. */
export function splitSummary(
  subtasks: Subtask[],
  { outcomes, published }: SplitResult,
  options: Options,
): string[] {
  return subtasks.map(function line({ slug }) {
    const branch = published.get(slug);
    const outcome = outcomes.get(slug);
    if (branch) return `${slug}: published on ${branch}`;
    if (!outcome) return `${slug}: never started`;
    if (outcome.verdict === PUBLISHED)
      return `${slug}: published (${outcome.reason || "see its dev tab"})`;
    if (outcome.status === "ready")
      return `${slug}: verified and reviewed, run /publish ${slug} in its dev tab`;
    return `${slug}: ${summary(outcome, slug, laneResume(options))}`;
  });
}

/** Plans the sub-issues of a split run, runs their lanes, and resolves with the summary. */
async function runSplit(context: SplitContext): Promise<{ done: boolean; message: string }> {
  const { options, workDir, umbrella } = context;
  const file = join(workDir, options.slug, "swarm", SUBTASKS_FILE);
  const subtasks = parseSubtasks(await readIfExists(file), options.slug);
  umbrella.log(`split into ${describeSubtasks(subtasks)}`);
  const stop = await planSubtasks(umbrella, subtasks, workDir);
  if (stop) return { done: false, message: summary(stop, options.slug) };
  const result = await runSubtasks(subtasks, createLanes(context), options.parallel);
  const lines = splitSummary(subtasks, result, options);
  const done = subtasks.every(function finished({ slug }) {
    return result.outcomes.get(slug)?.status === "ready";
  });
  return { done, message: lines.join("\n") };
}

/** Tells whether a rerun should go straight to the lanes: the run was split and planning is behind it. */
async function resumesSplit(options: Options, workDir: string): Promise<boolean> {
  if (PHASES.indexOf(options.from) <= PHASES.indexOf("plan")) return false;
  return (await readIfExists(join(workDir, options.slug, "swarm", SUBTASKS_FILE))) !== null;
}

/** The Claude Code config dir the roles use: the inherited one, or the default. */
function claudeConfigDir(env: Record<string, string>): string {
  return env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
}

/** Where the catalog's command files are installed for a kind. */
function catalogCommandsDir(kind: Kind, env: Record<string, string>): string {
  if (kind === "claude") return join(claudeConfigDir(env), "commands");
  return join(homedir(), ".config", "opencode", "commands");
}

/** The files in a repository that define its own command or skill called `name`. */
function projectCommandFiles(kind: Kind, name: string): string[] {
  if (kind === "claude") return [`.claude/skills/${name}/SKILL.md`, `.claude/commands/${name}.md`];
  return [`.opencode/commands/${name}.md`, `.opencode/command/${name}.md`];
}

/** The workflow commands the catalog installed that the repository also defines. */
async function findClashes(
  repo: string,
  kind: Kind,
  env: Record<string, string>,
): Promise<Clashes> {
  const commandsDir = catalogCommandsDir(kind, env);
  const found = await Promise.all(
    WORKFLOW_COMMANDS.map(async function clashOf(name): Promise<string[]> {
      if ((await readIfExists(join(commandsDir, `${name}.md`))) === null) return [];
      const theirs = await Promise.all(
        projectCommandFiles(kind, name).map(function read(file) {
          return readIfExists(join(repo, file));
        }),
      );
      return theirs.some(function exists(text) {
        return text !== null;
      })
        ? [name]
        : [];
    }),
  );
  return { names: found.flat(), commandsDir };
}

/** What keeps the mapped agents from their roles: the repository's agent, else the user's. */
async function checkAgents(
  agents: RoleAgents,
  repo: string,
  env: Record<string, string>,
): Promise<string[]> {
  const problems = await Promise.all(
    (Object.entries(agents) as [Role, string][]).map(async function problemsOf([role, agent]) {
      const definition =
        (await readIfExists(join(repo, ".claude", "agents", `${agent}.md`))) ??
        (await readIfExists(join(claudeConfigDir(env), "agents", `${agent}.md`)));
      return agentProblems(role, agent, definition);
    }),
  );
  return problems.flat();
}

/** Runs the conductor from the command line and resolves with the exit code. */
async function main(argv: string[]): Promise<number> {
  const options = optionsOrUsage(argv);
  if (!options) return 2;
  if (process.env.HERDR_ENV !== "1") {
    console.error("swarm: not running inside herdr. Start it from a herdr pane.");
    return 2;
  }
  const paths = await repoPaths();
  if (!paths) return 2;
  const [repo, workDir] = paths;
  const env = inheritedEnv(process.env);
  const problems = await checkAgents(options.agents, repo, env);
  if (problems.length) {
    console.error(
      problems
        .map(function line(problem) {
          return `swarm: ${problem}`;
        })
        .join("\n"),
    );
    return 2;
  }
  const clashes = await findClashes(repo, options.kind, env);
  const conductor = createHerdrConductor({
    slug: options.slug,
    repo,
    workDir,
    kind: options.kind,
    env,
    models: options.models,
    agents: options.agents,
    clashes,
  });
  if (clashes.names.length)
    conductor.log(
      `this repository has its own ${clashes.names
        .map(function slash(name) {
          return `/${name}`;
        })
        .join(", ")}: roles follow the catalog's files instead`,
    );
  conductor.log(
    Object.keys(env).length
      ? `roles inherit ${describeEnv(env)}`
      : "roles use the default Claude Code config (CLAUDE_CONFIG_DIR is not set)",
  );
  try {
    await conductor.setup();
    const outcome: Outcome = (await resumesSplit(options, workDir))
      ? { status: "split", phase: "plan", verdict: "SPLIT" }
      : await finish(await runPipeline(options, conductor), options, conductor);
    const { done, message } =
      outcome.status === "split"
        ? await runSplit({ options, repo, workDir, env, clashes, umbrella: conductor })
        : { done: outcome.status === "ready", message: summary(outcome, options.slug) };
    conductor.log(message);
    await conductor.notify(
      `${workspaceLabel(workDir, options.slug)}: ${done ? "ready" : "stopped"}`,
      message,
    );
    return done ? 0 : 1;
  } catch (error) {
    conductor.log(`failed: ${(error as Error).message}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
