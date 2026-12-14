import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";

import {
  branchPushed,
  worktreeClean,
  ensureWorktree,
  type Git,
  type Lanes,
  laneBranch,
  parseSubtasks,
  publishedBranch,
  runSubtasks,
  type Subtask,
  uncommittedLeft,
  worktreePath,
} from "../skills/swarm/scripts/subtasks.ts";
import type { Outcome } from "../skills/swarm/scripts/swarm.ts";

const READY: Outcome = { status: "ready", phase: "publish" };

/** A sub-issue that builds on `after`. */
function sub(slug: string, ...after: string[]): Subtask {
  return { slug, after };
}

/**
 * Lanes that record what happened, in order: `run <slug> <base>` when a lane starts, `done <slug>`
 * when it finishes, `publish <slug>` when its publish wait resolves. A lane finishes with its
 * scripted outcome (ready by default) after a tick, so lanes that start together overlap.
 */
function fakeLanes({
  outcomes = {},
  alreadyPublished = [],
  crash = [],
}: {
  outcomes?: Record<string, Outcome>;
  alreadyPublished?: string[];
  crash?: string[];
} = {}) {
  const events: string[] = [];
  const running = new Set<string>();
  const peak = { lanes: 0 };
  const lanes: Lanes = {
    async published({ slug }) {
      return alreadyPublished.includes(slug) ? laneBranch(slug) : null;
    },
    async run({ slug }, base) {
      events.push(`run ${slug} ${base ?? "-"}`);
      running.add(slug);
      peak.lanes = Math.max(peak.lanes, running.size);
      await tick();
      running.delete(slug);
      if (crash.includes(slug)) throw new Error(`${slug} lane crashed`);
      events.push(`done ${slug}`);
      return outcomes[slug] ?? READY;
    },
    async awaitPublish({ slug }) {
      await tick();
      events.push(`publish ${slug}`);
      return laneBranch(slug);
    },
    log() {},
  };
  return { lanes, events, peak };
}

test("parseSubtasks: reads the sub-issues in order, with their dependencies", () => {
  // Arrange
  const text = JSON.stringify([
    { slug: "issue-200" },
    { slug: "issue-201", after: ["issue-200"] },
    { slug: "issue-202", after: ["issue-200", "issue-201"] },
  ]);

  // Act
  const subtasks = parseSubtasks(text, "issue-197");

  // Assert
  assert.deepEqual(subtasks, [
    sub("issue-200"),
    sub("issue-201", "issue-200"),
    sub("issue-202", "issue-200", "issue-201"),
  ]);
});

test("parseSubtasks: rejects a missing, empty, or inconsistent list", () => {
  // Arrange
  const texts = [
    null,
    "not json",
    "[]",
    "{}",
    JSON.stringify([{ slug: "../etc" }]),
    JSON.stringify([{ slug: "a" }, { slug: "a" }]),
    JSON.stringify([{ slug: "issue-197" }]),
    JSON.stringify([{ slug: "a", after: ["ghost"] }]),
    JSON.stringify([{ slug: "a", after: "b" }]),
    JSON.stringify([
      { slug: "a", after: ["b"] },
      { slug: "b", after: ["a"] },
    ]),
  ];

  // Act
  const accepted = texts.filter((text) => {
    try {
      parseSubtasks(text, "issue-197");
      return true;
    } catch {
      return false;
    }
  });

  // Assert
  assert.deepEqual(accepted, []);
});

test("runSubtasks: runs independent sub-issues side by side, never more than the limit", async () => {
  // Arrange
  const { lanes, peak } = fakeLanes();
  const subtasks = [sub("a"), sub("b"), sub("c"), sub("d")];

  // Act
  const { outcomes } = await runSubtasks(subtasks, lanes, 2);

  // Assert
  assert.equal(peak.lanes, 2);
  assert.deepEqual(
    subtasks.map(({ slug }) => outcomes.get(slug)?.status),
    ["ready", "ready", "ready", "ready"],
  );
});

test("runSubtasks: a sub-issue starts after the one it needs is published, on its branch", async () => {
  // Arrange
  const { lanes, events } = fakeLanes();

  // Act
  await runSubtasks([sub("a"), sub("b", "a")], lanes, 3);

  // Assert
  assert.deepEqual(events, [
    "run a -",
    "done a",
    "publish a",
    `run b ${laneBranch("a")}`,
    "done b",
  ]);
});

test("runSubtasks: a failed sub-issue skips the ones that need it, and the others still run", async () => {
  // Arrange
  const blocked: Outcome = { status: "blocked", phase: "verify", verdict: "BLOCKED" };
  const { lanes, events } = fakeLanes({ outcomes: { a: blocked } });

  // Act
  const { outcomes } = await runSubtasks([sub("a"), sub("b", "a"), sub("c")], lanes, 3);

  // Assert
  assert.deepEqual(outcomes.get("a"), blocked);
  assert.equal(outcomes.get("b")?.verdict, "SKIPPED");
  assert.ok(outcomes.get("b")?.reason?.includes("a"));
  assert.equal(outcomes.get("c")?.status, "ready");
  assert.equal(events.includes(`run b ${laneBranch("a")}`), false);
});

test("runSubtasks: an already-published sub-issue is not run again, and the next builds on it", async () => {
  // Arrange
  const { lanes, events } = fakeLanes({ alreadyPublished: ["a"] });

  // Act
  const { published } = await runSubtasks([sub("a"), sub("b", "a")], lanes, 3);

  // Assert
  assert.deepEqual(events, [`run b ${laneBranch("a")}`, "done b"]);
  assert.equal(published.get("a"), laneBranch("a"));
});

test("runSubtasks: a lane that throws ends that sub-issue with its error", async () => {
  // Arrange
  const { lanes } = fakeLanes({ crash: ["a"] });

  // Act
  const { outcomes } = await runSubtasks([sub("a"), sub("b")], lanes, 3);

  // Assert
  assert.equal(outcomes.get("a")?.status, "stopped");
  assert.ok(outcomes.get("a")?.reason?.includes("a lane crashed"));
  assert.equal(outcomes.get("b")?.status, "ready");
});

/**
 * A fake git for one repository: `worktrees` are the existing worktree paths, and `state` sets
 * what `rev-parse @{u}`, `status`, and `rev-list` answer in the worktree. Records every call.
 */
function fakeGit({
  worktrees = [],
  upstream = null,
  status = "",
  unpushed = "0",
  branch = true,
  remote = "origin",
}: {
  worktrees?: string[];
  upstream?: string | null;
  status?: string;
  unpushed?: string;
  branch?: boolean;
  remote?: string;
} = {}) {
  const calls: string[][] = [];
  const git: Git = async function git(cwd, ...args) {
    calls.push([cwd, ...args]);
    const command = args.join(" ");
    if (command === "worktree list --porcelain")
      return worktrees.map((path) => `worktree ${path}\nHEAD abc`).join("\n\n");
    if (command === "rev-parse --abbrev-ref @{u}") {
      if (upstream === null) throw new Error("no upstream");
      return upstream;
    }
    if (command === "status --porcelain --untracked-files=normal") return status;
    if (command === "rev-list --count @{u}..HEAD") return unpushed;
    if (command === "rev-parse --abbrev-ref HEAD") return laneBranch("issue-200");
    if (command.startsWith("rev-parse --verify")) {
      if (!branch) throw new Error("no such branch");
      return "abc";
    }
    if (command.startsWith("config branch.")) return remote;
    if (command.startsWith("rev-list --count swarm/")) {
      if (upstream === null) throw new Error("no upstream");
      return unpushed;
    }
    return "";
  };
  return { git, calls };
}

const REPO = "/work/paxis-zero";

test("worktreePath: puts each sub-issue's worktree next to the checkout", () => {
  // Arrange
  const slugs = ["issue-200", "issue-201"];

  // Act
  const paths = slugs.map((slug) => worktreePath(REPO, slug));

  // Assert
  assert.deepEqual(paths, ["/work/paxis-zero.swarm/issue-200", "/work/paxis-zero.swarm/issue-201"]);
});

test("ensureWorktree: adds the sub-issue's branch from its base, or reuses the worktree", async () => {
  // Arrange
  const path = worktreePath(REPO, "issue-201");
  const fresh = fakeGit();
  const existing = fakeGit({ worktrees: [path] });

  // Act
  const created = await ensureWorktree(fresh.git, REPO, "issue-201", laneBranch("issue-200"));
  const reused = await ensureWorktree(existing.git, REPO, "issue-201", null);

  // Assert
  assert.deepEqual([created, reused], [path, path]);
  assert.deepEqual(fresh.calls.filter(([, command]) => command === "worktree").at(-1), [
    REPO,
    "worktree",
    "add",
    "--no-track",
    "-b",
    laneBranch("issue-201"),
    path,
    laneBranch("issue-200"),
  ]);
  assert.equal(
    existing.calls.some(([, , verb]) => verb === "add"),
    false,
  );
});

test("publishedBranch: only a pushed, clean branch with an upstream counts as published", async () => {
  // Arrange
  const path = worktreePath(REPO, "issue-200");
  const cases = [
    fakeGit(),
    fakeGit({ worktrees: [path] }),
    fakeGit({ worktrees: [path], upstream: "origin/swarm/issue-200", status: " M src/a.ts" }),
    fakeGit({ worktrees: [path], upstream: "origin/swarm/issue-200", unpushed: "1" }),
    fakeGit({ worktrees: [path], upstream: "origin/swarm/issue-200" }),
  ];

  // Act
  const branches = await Promise.all(
    cases.map(({ git }) => publishedBranch(git, REPO, "issue-200")),
  );

  // Assert
  assert.deepEqual(branches, [null, null, null, null, laneBranch("issue-200")]);
});

test("publishedBranch: a new file nobody committed keeps the branch from counting as published", async () => {
  // Arrange
  const path = worktreePath(REPO, "issue-200");
  const { git } = fakeGit({
    worktrees: [path],
    upstream: "origin/swarm/issue-200",
    status: "?? src/new.ts",
  });

  // Act
  const branch = await publishedBranch(git, REPO, "issue-200");

  // Assert
  assert.equal(branch, null);
});

test("uncommittedLeft: lists what is left uncommitted when only that holds a pushed branch back", async () => {
  // Arrange
  const path = worktreePath(REPO, "issue-200");
  const pushed = { worktrees: [path], upstream: "origin/swarm/issue-200" };
  const cases = [
    fakeGit({ ...pushed, status: "?? src/new.ts\n?? out.log" }),
    fakeGit({ ...pushed, status: " M package-lock.json\n?? src/new.ts" }),
    fakeGit({ ...pushed, status: "?? src/new.ts", unpushed: "1" }),
    fakeGit({ worktrees: [path], status: "?? src/new.ts" }),
    fakeGit(pushed),
  ];

  // Act
  const left = await Promise.all(cases.map(({ git }) => uncommittedLeft(git, REPO, "issue-200")));

  // Assert
  assert.deepEqual(left, [
    ["?? src/new.ts", "?? out.log"],
    ["M package-lock.json", "?? src/new.ts"],
    [],
    [],
    [],
  ]);
});

test("branchPushed: the branch must exist and have been pushed; a remote branch deleted after merging still counts", async () => {
  // Arrange
  const cases = [
    fakeGit({ upstream: "origin/swarm/issue-200" }),
    fakeGit({ upstream: null }),
    fakeGit({ upstream: "origin/swarm/issue-200", unpushed: "2" }),
    fakeGit({ branch: false }),
    fakeGit({ remote: "" }),
  ];

  // Act
  const pushed = await Promise.all(cases.map(({ git }) => branchPushed(git, REPO, "issue-200")));

  // Assert
  assert.deepEqual(pushed, [true, true, false, false, false]);
});

test("worktreeClean: a worktree git still lists but whose folder is gone counts as clean", async () => {
  // Arrange
  const path = worktreePath(REPO, "issue-200");
  const listed = fakeGit({ worktrees: [path] });
  const gone: Git = async function git(cwd, ...args) {
    if (cwd === path) throw new Error(`cannot change to '${path}'`);
    return listed.git(cwd, ...args);
  };
  const dirty = fakeGit({ worktrees: [path], status: " M src/a.ts" });

  // Act
  const clean = await Promise.all([
    worktreeClean(gone, REPO, "issue-200"),
    worktreeClean(dirty.git, REPO, "issue-200"),
  ]);

  // Assert
  assert.deepEqual(clean, [true, false]);
});
