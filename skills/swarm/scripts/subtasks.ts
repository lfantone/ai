/**
 * @file Runs the sub-issues of a split run. Each sub-issue is a lane: its own worktree and
 * branch, with dev, verifier, and reviewer tabs. Independent lanes run side by side, up to a
 * limit; a lane that needs another starts once that one is published (`/publish`), on its branch.
 */
import { basename, dirname, join } from "node:path";

import type { Outcome } from "./swarm.ts";

/** A sub-issue: its work dir slug and the sub-issues it builds on. */
export interface Subtask {
  slug: string;
  after: string[];
}

/** What happened to each sub-issue, and the branch of each one that was published. */
export interface SplitResult {
  outcomes: Map<string, Outcome>;
  published: Map<string, string>;
}

/**
 * What the scheduler needs from the outside world.
 * - `published`: the branch of a sub-issue that is already published, or null.
 * - `run`: runs a sub-issue's lane, from `base` (a published branch it builds on) or the checkout.
 * - `awaitPublish`: resolves with the sub-issue's branch once the user published it.
 */
export interface Lanes {
  published(subtask: Subtask): Promise<string | null>;
  run(subtask: Subtask, base: string | null): Promise<Outcome>;
  awaitPublish(subtask: Subtask): Promise<string>;
  log(message: string): void;
}

type Event =
  | { kind: "finished"; slug: string; outcome: Outcome }
  | { kind: "published"; slug: string; branch: string };

interface Schedule {
  pending: Subtask[];
  lanes: Map<string, Promise<Event>>;
  publishing: Map<string, Promise<Event>>;
  outcomes: Map<string, Outcome>;
  published: Map<string, string>;
}

const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** One entry of the sub-issues file, checked. */
function toSubtask(entry: unknown): Subtask {
  const { slug, after = [] } = (entry ?? {}) as { slug?: unknown; after?: unknown };
  if (typeof slug !== "string" || !SLUG_PATTERN.test(slug))
    throw new Error(`invalid sub-issue slug ${JSON.stringify(slug)}`);
  if (!Array.isArray(after) || !after.every(isString))
    throw new Error(`${slug}: "after" must be a list of slugs`);
  return { slug, after };
}

/** Tells whether `value` is a string. */
function isString(value: unknown): value is string {
  return typeof value === "string";
}

/** The slugs a sub-issue needs that are not sub-issues of this split. */
function unknownDependencies({ after }: Subtask, slugs: Set<string>): string[] {
  return after.filter(function isUnknown(dep) {
    return !slugs.has(dep);
  });
}

/** Tells whether the dependencies form a cycle, by peeling off sub-issues whose needs are met. */
function hasCycle(subtasks: Subtask[], done: Set<string> = new Set()): boolean {
  const ready = subtasks.filter(function canRun({ slug, after }) {
    return (
      !done.has(slug) &&
      after.every(function isDone(dep) {
        return done.has(dep);
      })
    );
  });
  if (ready.length === 0) return done.size < subtasks.length;
  return hasCycle(subtasks, new Set([...done, ...ready.map(slugOf)]));
}

/** A sub-issue's slug. */
function slugOf({ slug }: Subtask): string {
  return slug;
}

/**
 * Reads the lead's sub-issues file: a JSON array of `{ "slug", "after" }`, in the order to do them.
 * @throws when the file is missing or not such a list, a slug is invalid, repeated, or the parent's,
 * a dependency is not one of the sub-issues, or the dependencies form a cycle.
 */
export function parseSubtasks(text: string | null, parent: string): Subtask[] {
  if (text === null) throw new Error("the lead wrote no sub-issues file");
  const entries: unknown = JSON.parse(text);
  if (!Array.isArray(entries) || entries.length === 0)
    throw new Error("the sub-issues file must be a non-empty JSON array");
  const subtasks = entries.map(toSubtask);
  const slugs = new Set(subtasks.map(slugOf));
  if (slugs.size < subtasks.length) throw new Error("a sub-issue slug is listed twice");
  if (slugs.has(parent)) throw new Error(`${parent} cannot be its own sub-issue`);
  const unknown = subtasks.flatMap(function unknownOf(subtask) {
    return unknownDependencies(subtask, slugs);
  });
  if (unknown.length) throw new Error(`unknown dependencies: ${unknown.join(", ")}`);
  if (hasCycle(subtasks)) throw new Error("the sub-issues depend on each other in a cycle");
  return subtasks;
}

/** Tells whether a dependency ended without being ready, so its dependents can never start. */
function hasFailed(outcomes: Map<string, Outcome>, dep: string): boolean {
  const outcome = outcomes.get(dep);
  return outcome !== undefined && outcome.status !== "ready";
}

/** The outcome of a sub-issue that cannot start because `dep` did not finish. */
function skipped(dep: string): Outcome {
  return { status: "stopped", phase: "implement", verdict: "SKIPPED", reason: `needs ${dep}` };
}

/** The outcome of a lane that threw instead of finishing. */
function crashed(error: unknown): Outcome {
  return {
    status: "stopped",
    phase: "implement",
    verdict: "ERROR",
    reason: (error as Error).message,
  };
}

/** Starts a sub-issue's lane on the branch of the last sub-issue it builds on. */
function startLane(subtask: Subtask, schedule: Schedule, lanes: Lanes): Promise<Event> {
  const lastDep = subtask.after.at(-1);
  const base = lastDep ? (schedule.published.get(lastDep) ?? null) : null;
  lanes.log(`${subtask.slug}: starting its lane${base ? ` on ${base}` : ""}`);
  return lanes.run(subtask, base).then(
    function finished(outcome): Event {
      return { kind: "finished", slug: subtask.slug, outcome };
    },
    function failed(error): Event {
      return { kind: "finished", slug: subtask.slug, outcome: crashed(error) };
    },
  );
}

/** Waits for the user to publish a finished sub-issue that others build on. */
function startPublishWait(subtask: Subtask, lanes: Lanes): Promise<Event> {
  return lanes.awaitPublish(subtask).then(function published(branch): Event {
    return { kind: "published", slug: subtask.slug, branch };
  });
}

/** Tells whether any pending sub-issue builds on `slug`. */
function isNeeded(slug: string, pending: Subtask[]): boolean {
  return pending.some(function needs({ after }) {
    return after.includes(slug);
  });
}

/** Folds one event into the schedule. */
function apply(event: Event, schedule: Schedule, all: Subtask[], lanes: Lanes): Schedule {
  if (event.kind === "published") {
    lanes.log(`${event.slug} is published on ${event.branch}`);
    return {
      ...schedule,
      publishing: without(schedule.publishing, event.slug),
      published: new Map([...schedule.published, [event.slug, event.branch]]),
    };
  }
  const outcomes = new Map([...schedule.outcomes, [event.slug, event.outcome]]);
  const lanesLeft = without(schedule.lanes, event.slug);
  if (event.outcome.status !== "ready" || !isNeeded(event.slug, schedule.pending))
    return { ...schedule, lanes: lanesLeft, outcomes };
  const subtask = all.find(function isIt({ slug }) {
    return slug === event.slug;
  }) as Subtask;
  lanes.log(`waiting for /publish ${event.slug}: the sub-issues after it build on its branch`);
  return {
    ...schedule,
    lanes: lanesLeft,
    outcomes,
    publishing: new Map([...schedule.publishing, [event.slug, startPublishWait(subtask, lanes)]]),
  };
}

/** A copy of `map` without `key`. */
function without<V>(map: Map<string, V>, key: string): Map<string, V> {
  return new Map(
    [...map].filter(function keep([k]) {
      return k !== key;
    }),
  );
}

/** Starts what can start, waits for the next event, and repeats until nothing is left. */
async function advance(
  schedule: Schedule,
  all: Subtask[],
  lanes: Lanes,
  parallel: number,
): Promise<SplitResult> {
  const blocked = schedule.pending.filter(function dependsOnFailure({ after }) {
    return after.some(function failed(dep) {
      return hasFailed(schedule.outcomes, dep);
    });
  });
  const waiting = schedule.pending.filter(function notBlocked(subtask) {
    return !blocked.includes(subtask);
  });
  const free = Math.max(0, parallel - schedule.lanes.size);
  const starting = waiting
    .filter(function depsPublished({ after }) {
      return after.every(function isPublished(dep) {
        return schedule.published.has(dep);
      });
    })
    .slice(0, free);
  const next: Schedule = {
    ...schedule,
    pending: waiting.filter(function notStarting(subtask) {
      return !starting.includes(subtask);
    }),
    outcomes: new Map([
      ...schedule.outcomes,
      ...blocked.map(function skip({ slug, after }): [string, Outcome] {
        const failedDep = after.find(function failed(dep) {
          return hasFailed(schedule.outcomes, dep);
        }) as string;
        return [slug, skipped(failedDep)];
      }),
    ]),
  };
  const lanesNow = new Map([
    ...next.lanes,
    ...starting.map(function start(subtask): [string, Promise<Event>] {
      return [subtask.slug, startLane(subtask, next, lanes)];
    }),
  ]);
  const inFlight = [...lanesNow.values(), ...next.publishing.values()];
  if (inFlight.length === 0) return { outcomes: next.outcomes, published: next.published };
  const event = await Promise.race(inFlight);
  return advance(apply(event, { ...next, lanes: lanesNow }, all, lanes), all, lanes, parallel);
}

/**
 * Runs every sub-issue's lane: at most `parallel` at once, each one only after the sub-issues it
 * builds on are published, and none whose dependency failed. Already-published sub-issues count
 * as done.
 */
export async function runSubtasks(
  subtasks: Subtask[],
  lanes: Lanes,
  parallel: number,
): Promise<SplitResult> {
  const branches = await Promise.all(
    subtasks.map(function publishedOf(subtask) {
      return lanes.published(subtask);
    }),
  );
  const published = new Map(
    subtasks.flatMap(function withBranch({ slug }, index): [string, string][] {
      const branch = branches[index];
      return branch ? [[slug, branch]] : [];
    }),
  );
  const outcomes = new Map(
    [...published.keys()].map(function done(slug): [string, Outcome] {
      return [slug, { status: "ready", phase: "publish", verdict: "PUBLISHED" }];
    }),
  );
  const pending = subtasks.filter(function notPublished({ slug }) {
    return !published.has(slug);
  });
  const schedule: Schedule = {
    pending,
    lanes: new Map(),
    publishing: new Map(),
    outcomes,
    published,
  };
  return advance(schedule, subtasks, lanes, parallel);
}

/** Runs git in a directory and resolves with its trimmed output. */
export type Git = (cwd: string, ...args: string[]) => Promise<string>;

/** Where a sub-issue's worktree lives: next to the checkout, `<repo>.swarm/<slug>`. */
export function worktreePath(repo: string, slug: string): string {
  return join(dirname(repo), `${basename(repo)}.swarm`, slug);
}

/** The branch a sub-issue's worktree works on. */
export function laneBranch(slug: string): string {
  return `swarm/${slug}`;
}

/** Tells whether `path` is one of the repository's worktrees. */
async function isWorktree(git: Git, repo: string, path: string): Promise<boolean> {
  const list = await git(repo, "worktree", "list", "--porcelain");
  return list.split("\n").includes(`worktree ${path}`);
}

/** Tells whether the sub-issue's worktree exists. */
export function hasWorktree(git: Git, repo: string, slug: string): Promise<boolean> {
  return isWorktree(git, repo, worktreePath(repo, slug));
}

/**
 * The sub-issue's worktree, created on its `swarm/<slug>` branch from `base` (or the checkout's
 * current commit) unless it exists already.
 */
export async function ensureWorktree(
  git: Git,
  repo: string,
  slug: string,
  base: string | null,
): Promise<string> {
  const path = worktreePath(repo, slug);
  if (await isWorktree(git, repo, path)) return path;
  await git(repo, "worktree", "add", "--no-track", "-b", laneBranch(slug), path, base ?? "HEAD");
  return path;
}

/** Runs git and resolves with null instead of throwing. */
async function gitOrNull(git: Git, cwd: string, ...args: string[]): Promise<string | null> {
  try {
    return await git(cwd, ...args);
  } catch {
    return null;
  }
}

/** `git status` that always lists untracked files, whatever `status.showUntrackedFiles` says. */
const STATUS = ["status", "--porcelain", "--untracked-files=normal"] as const;

/**
 * The branch of a published sub-issue, or null. Published means what `/publish` leaves behind:
 * the branch has an upstream, nothing is left to commit (untracked files included: a new file
 * nobody added would be missing for the sub-issues built on it), and nothing is left to push. A
 * lane branch has no upstream until then.
 */
export async function publishedBranch(
  git: Git,
  repo: string,
  slug: string,
): Promise<string | null> {
  const path = worktreePath(repo, slug);
  if (!(await isWorktree(git, repo, path))) return null;
  const upstream = await gitOrNull(git, path, "rev-parse", "--abbrev-ref", "@{u}");
  if (!upstream) return null;
  const [status, unpushed] = await Promise.all([
    git(path, ...STATUS),
    git(path, "rev-list", "--count", "@{u}..HEAD"),
  ]);
  if (status !== "" || unpushed !== "0") return null;
  return git(path, "rev-parse", "--abbrev-ref", "HEAD");
}

/**
 * The changes that alone keep a pushed sub-issue from counting as published, as `git status`
 * lines (`?? new.ts`, `M package-lock.json`): it has an upstream and nothing to push, but
 * something is left uncommitted. Empty otherwise.
 */
export async function uncommittedLeft(git: Git, repo: string, slug: string): Promise<string[]> {
  const path = worktreePath(repo, slug);
  if (!(await isWorktree(git, repo, path))) return [];
  if (!(await gitOrNull(git, path, "rev-parse", "--abbrev-ref", "@{u}"))) return [];
  const [status, unpushed] = await Promise.all([
    git(path, ...STATUS),
    git(path, "rev-list", "--count", "@{u}..HEAD"),
  ]);
  if (unpushed !== "0") return [];
  return status
    .split("\n")
    .filter(Boolean)
    .map(function trimmed(line) {
      return line.trim();
    });
}

/**
 * Tells whether a sub-issue's branch still exists and was pushed: it was pushed with an upstream,
 * and has nothing left to push, or its remote branch is gone (merged and deleted).
 */
export async function branchPushed(git: Git, repo: string, slug: string): Promise<boolean> {
  const branch = laneBranch(slug);
  const exists = await gitOrNull(
    git,
    repo,
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${branch}`,
  );
  if (exists === null) return false;
  if (!(await gitOrNull(git, repo, "config", `branch.${branch}.remote`))) return false;
  const unpushed = await gitOrNull(git, repo, "rev-list", "--count", `${branch}@{u}..${branch}`);
  return unpushed === null || unpushed === "0";
}

/**
 * Tells whether a sub-issue's worktree, if it still has one, has nothing left to commit. A worktree
 * git still lists but whose folder is gone (deleted by hand, not yet pruned) has nothing either.
 */
export async function worktreeClean(git: Git, repo: string, slug: string): Promise<boolean> {
  const path = worktreePath(repo, slug);
  if (!(await isWorktree(git, repo, path))) return true;
  const status = await gitOrNull(git, path, ...STATUS);
  return status === null || status === "";
}
