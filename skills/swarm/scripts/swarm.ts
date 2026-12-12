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
import { mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs as parseCommandLine, promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const PHASES = ["investigate", "plan", "implement", "verify", "inspect"] as const;

export type Phase = (typeof PHASES)[number];
export type Role = "po" | "lead" | "dev" | "verifier" | "reviewer";
export type Kind = "claude" | "opencode";
export type Status = "ready" | "blocked" | "stopped" | "exhausted";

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
  launch(choice: ModelChoice): Launch;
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

/**
 * The role that runs a phase, the verdict that ends it, and the verdict that sends it back to the
 * developer.
 */
interface Stage {
  role: Role;
  pass: string;
  retry?: string;
}

export interface Options {
  slug: string;
  ticket: string;
  kind: Kind;
  from: Phase;
  rounds: number;
  verify: string;
  models: Models;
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
  step(role: Role, command: string): Promise<Verdict>;
  log(message: string): void;
}

export type Herdr = <T>(args: string[]) => Promise<T>;

export interface Files {
  read(file: string): Promise<string | null>;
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
  notify(title: string, body: string): Promise<void>;
}

export interface Context {
  slug: string;
  repo: string;
  workDir: string;
  kind: Kind;
  env?: Record<string, string>;
  models?: Models;
}

interface Session extends Context, Deps {
  swarmDir: string;
  env: Record<string, string>;
  models: Models;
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
  lead: { title: "lead developer", fresh: true, verdicts: FINISHED },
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
      CLEAN: "your verdict is approve or approve-with-nits",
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

/** Claude Code takes the model and effort as flags. */
function claudeLaunch({ model, effort }: ModelChoice): Launch {
  return { args: ["--model", model, "--effort", effort], env: {} };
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
  claude: { newSession: "/clear", nameFlag: "-n", launch: claudeLaunch },
  opencode: { newSession: "/new", launch: opencodeLaunch },
};

export const STAGES: Record<Phase, Stage> = {
  investigate: { role: "po", pass: "DONE" },
  plan: { role: "lead", pass: "DONE" },
  implement: { role: "dev", pass: "DONE" },
  verify: { role: "verifier", pass: "PASS", retry: "FAIL" },
  inspect: { role: "reviewer", pass: "CLEAN", retry: "CHANGES" },
};

export const USAGE = [
  "usage: swarm <slug> [ticket] [--kind claude|opencode] [--from <phase>] [--rounds <n>]",
  "             [--verify <target>] [--model <role>=<model>]... [--effort <role>=<level>]...",
].join("\n");

const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NAME_MAX = 32;
const REASON_MAX = 200;
const START_ATTEMPTS = 10;
const START_RETRY_MS = 500;
const START_TIMEOUT_MS = "120000";
const NEW_SESSION_SETTLE_MS = 1500;
const SETTLED_ERRORS = new Set(["agent_prompt_stalled", "agent_blocked", "timeout"]);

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
    },
  });
  const [slug, ...ticket] = positionals;
  const rounds = Number(values.rounds);
  assert.ok(slug, "a slug is required");
  assert.ok(SLUG_PATTERN.test(slug), `invalid slug "${slug}": use letters, digits, . _ -`);
  assert.ok(isKind(values.kind), `--kind must be one of ${Object.keys(KINDS).join(", ")}`);
  assert.ok(isPhase(values.from), `--from must be one of ${PHASES.join(", ")}`);
  assert.ok(Number.isInteger(rounds) && rounds > 0, "--rounds must be a positive integer");
  return {
    slug,
    ticket: ticket.join(" ") || slug,
    kind: values.kind,
    from: values.from,
    rounds,
    verify: values.verify,
    models: modelsFrom(values.model, values.effort),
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

/** One verdict word with its meaning, as the brief lists it. */
function describeVerdict([word, meaning]: [string, string]): string {
  return `${word} if ${meaning}`;
}

/**
 * The one-line message a role reads before each command: who it is, the slug, and how to report
 * that the command is done (a verdict line in `doneFile`).
 */
export function roleBrief(role: Role, slug: string, doneFile: string): string {
  const { title, verdicts } = ROLES[role];
  return [
    `You are the ${title} in a swarm pipeline for ${slug}; a script drives it and my next message is the workflow command to run.`,
    `The work dir slug is ${slug}: always use exactly that slug.`,
    "Stop and ask the user wherever the command says to; they answer in this tab.",
    `When the command is completely finished, and only then, write one line as the whole content of ${doneFile}: the verdict word first, then a reason in under 15 words (e.g. "FAIL V2, V5: login redirect loops").`,
    `Verdicts: ${Object.entries(verdicts).map(describeVerdict).join("; ")}.`,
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
 * phase runs again, up to `rounds` times.
 * @returns null when the phase passes, or the outcome that ends the pipeline.
 */
async function runPhase(
  phase: Phase,
  options: Options,
  conductor: Conductor,
  round = 1,
): Promise<Outcome | null> {
  const { role, pass, retry } = STAGES[phase];
  if (retry) conductor.log(`${phase}: round ${round} of ${options.rounds}`);
  const result = await conductor.step(role, commandFor(phase, options));
  if (result.verdict === pass) return null;
  if (result.verdict !== retry) return endAt(statusOf(result), phase, result);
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

/** What the user reads at the end: what happened, why, and the command that resumes. */
export function summary(outcome: Outcome, slug: string): string {
  const resume = `swarm ${slug} --from ${outcome.phase}`;
  const said = outcome.reason ? `${outcome.verdict}: ${outcome.reason}` : outcome.verdict;
  switch (outcome.status) {
    case "ready":
      return `${slug} is verified and reviewed: run /publish ${slug} in the dev tab.`;
    case "blocked":
      return `${outcome.phase} is ${said}. Fix the environment in the verifier tab, then: ${resume}`;
    case "exhausted":
      return `${outcome.phase} still says ${said} after the last round. Take over, then: ${resume}`;
    case "stopped":
      return `${outcome.phase} stopped with ${said}. See its tab, then: ${resume}`;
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
  files: { read: readIfExists, remove: removeFile, mkdir: makeDir },
  sleep,
  log: printLine,
};

/** The file a role writes its verdict line to. */
function doneFile({ swarmDir }: Session, role: Role): string {
  return join(swarmDir, `${role}.done`);
}

/** How a role's agent starts in this session: its kind's arguments and tab variables for its model. */
function launchFor(session: Session, role: Role): Launch {
  return KINDS[session.kind].launch(session.models[role]);
}

/** The native arguments that start a role's agent: its session name, model, and effort. */
function agentArgs(session: Session, role: Role): string[] {
  const { nameFlag } = KINDS[session.kind];
  const name = agentName(session.slug, role);
  return [...(nameFlag ? [nameFlag, name] : []), ...launchFor(session, role).args];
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
 * Submits a message and waits for the agent to settle. A stalled or blocked submission settles
 * later, so it is not an error.
 */
async function submit(session: Session, name: string, text: string): Promise<void> {
  try {
    await session.herdr(["agent", "prompt", name, text, "--wait"]);
  } catch (error) {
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

/** Opens one tab per role in `workspace`, in order, and resolves with their pane ids. */
async function openTabs(
  session: Session,
  workspace: string,
  [role, ...rest]: Role[],
): Promise<string[]> {
  if (!role) return [];
  const tab = await session.herdr<CreatedTab>([
    "tab",
    "create",
    ...flags({ workspace, cwd: session.repo, label: role, noFocus: true }),
    ...envFlags(tabEnv(session, role)),
  ]);
  return [tab.root_pane.pane_id, ...(await openTabs(session, workspace, rest))];
}

/**
 * Opens a pane for each role: in the slug's workspace if it exists, else in a new workspace whose
 * first tab goes to the first role.
 */
async function openPanes(session: Session, roles: Role[]): Promise<string[]> {
  const label = workspaceLabel(session.workDir, session.slug);
  const [first, ...rest] = roles;
  const { workspaces = [] } = await session.herdr<WorkspaceList>(["workspace", "list"]);
  const existing = workspaces.find(function hasLabel(ws) {
    return ws.label === label;
  });
  if (existing) return openTabs(session, existing.workspace_id, roles);
  const created = await session.herdr<CreatedWorkspace>([
    "workspace",
    "create",
    ...flags({ cwd: session.repo, label, noFocus: true }),
    ...envFlags(tabEnv(session, first)),
  ]);
  await session.herdr(["tab", "rename", created.tab.tab_id, first]);
  return [
    created.root_pane.pane_id,
    ...(await openTabs(session, created.workspace.workspace_id, rest)),
  ];
}

/** The roles whose agent is not running. */
async function missingRoles(session: Session): Promise<Role[]> {
  const { agents = [] } = await session.herdr<AgentList>(["agent", "list"]);
  const running = new Set(
    agents.map(function nameOf(agent) {
      return agent.name;
    }),
  );
  return (Object.keys(ROLES) as Role[]).filter(function isMissing(role) {
    return !running.has(agentName(session.slug, role));
  });
}

/** Starts each role's agent in the pane at the same position, one after the other. */
async function startAgents(
  session: Session,
  [role, ...roles]: Role[],
  [pane, ...panes]: string[],
): Promise<void> {
  if (!role) return;
  session.log(
    `starting ${agentName(session.slug, role)} (${session.kind}, ${describeChoice(session.models[role])})`,
  );
  await startAgent(session, role, pane);
  await startAgents(session, roles, panes);
}

/** Starts an agent for every role that has none, reusing the slug's workspace when it exists. */
async function setup(session: Session): Promise<void> {
  await session.files.mkdir(session.swarmDir);
  const roles = await missingRoles(session);
  const running = (Object.keys(ROLES) as Role[]).filter(function isRunning(role) {
    return !roles.includes(role);
  });
  if (running.length)
    session.log(`reusing ${running.join(", ")}: they keep their model and account`);
  if (roles.length === 0) return;
  await startAgents(session, roles, await openPanes(session, roles));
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
 * Runs one workflow command in a role's tab: a new session if the role is fresh, its brief, the
 * command, then its verdict.
 */
async function step(session: Session, role: Role, command: string): Promise<Verdict> {
  const name = agentName(session.slug, role);
  const file = doneFile(session, role);
  await session.files.remove(file);
  if (ROLES[role].fresh) {
    await session.herdr(["agent", "prompt", name, KINDS[session.kind].newSession]);
    await session.sleep(NEW_SESSION_SETTLE_MS);
  }
  await submit(session, name, roleBrief(role, session.slug, file));
  session.log(`${name} ← ${command}`);
  await submit(session, name, command);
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
    swarmDir: join(context.workDir, context.slug, "swarm"),
    env: context.env ?? {},
    models: context.models ?? ROLE_MODELS,
  };
  return {
    setup() {
      return setup(session);
    },
    step(role: Role, command: string) {
      return step(session, role, command);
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
  const conductor = createHerdrConductor({
    slug: options.slug,
    repo,
    workDir,
    kind: options.kind,
    env,
    models: options.models,
  });
  conductor.log(
    Object.keys(env).length
      ? `roles inherit ${describeEnv(env)}`
      : "roles use the default Claude Code config (CLAUDE_CONFIG_DIR is not set)",
  );
  try {
    await conductor.setup();
    const outcome = await runPipeline(options, conductor);
    const message = summary(outcome, options.slug);
    conductor.log(message);
    await conductor.notify(`${workspaceLabel(workDir, options.slug)}: ${outcome.status}`, message);
    return outcome.status === "ready" ? 0 : 1;
  } catch (error) {
    conductor.log(`failed: ${(error as Error).message}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
