import "../../scripts/test-tmp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup } from "../api/testing.ts";
import type { CommandRunner } from "../tracker/forge.ts";
import { createCheck, createProject } from "./create.ts";

const REMOTE = "git@github.com:acme/pocket-router.git";

function sh(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });
}

/** A Development directory of its own; checkouts in it have an origin and a commit, without the network. */
function area() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dashboard-development-")));
  const checkout = (name: string, remote: string | null = REMOTE) => {
    const dir = join(root, name);
    mkdirSync(dir);
    sh(dir, "init", "--quiet", "-b", "main");
    if (remote) sh(dir, "remote", "add", "origin", remote);
    sh(dir, "commit", "--quiet", "--allow-empty", "-m", "init");
    if (remote) {
      // The trunk is known from origin/HEAD, as in a checkout made by clone: no network to read it.
      sh(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
      sh(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    }
    return dir;
  };
  /** A bare repository that `file://` clones from, made outside the root. */
  const origin = () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "dashboard-origin-")));
    const bare = join(base, "origin.git");
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", bare]);
    const work = join(base, "seed");
    mkdirSync(work);
    sh(work, "init", "--quiet", "-b", "main");
    sh(work, "commit", "--quiet", "--allow-empty", "-m", "init");
    sh(work, "push", "--quiet", bare, "HEAD:main");
    return `file://${bare}`;
  };
  return { root, checkout, origin };
}

/** The Paseo CLI as a test runs it: renames are recorded, and fail when told to. */
function cli(fail = "") {
  const calls: string[][] = [];
  const run: CommandRunner = async (_command, args) => {
    calls.push(args);
    return fail ? { code: 1, stdout: "", stderr: fail } : { code: 0, stdout: "{}", stderr: "" };
  };
  return { calls, run, cli: ["paseo"] };
}

const names = async (fake: { api(): { projects: { list(): Promise<{ projects: { projectDisplayName: string }[] }> } } }) =>
  (await fake.api().projects.list()).projects.map((p) => p.projectDisplayName);

test("a checkout under Development becomes a Paseo project listed in the space, and asking again changes nothing", async () => {
  const { root, checkout } = area();
  const dir = checkout("pocket-router");
  const { ctx, fake, sync, remoteFile, stop } = await setup({ projects: [] });
  const tools = cli();
  const deps = { root, ...tools };
  try {
    const first = await createProject(ctx, fake.api(), { path: dir }, deps);
    assert.equal(first.error, "");
    assert.equal(first.note, "");
    assert.deepEqual([first.ok, first.existing, first.cloned, first.done, first.name, first.project, first.space], [true, false, false, true, "pocket-router", "pocket-router", "TST"]);
    assert.match(first.project_id, /^prj_/);
    assert.deepEqual(fake.opened, [dir]);
    assert.equal(sync().plan.space!.projects["pocket-router"]!.remote, REMOTE);
    assert.deepEqual(tools.calls, [], "the folder's name needs no rename");

    const again = await createProject(ctx, fake.api(), { path: dir }, deps);
    assert.deepEqual([again.ok, again.existing, again.project_id, again.project, again.error], [true, true, first.project_id, "pocket-router", ""]);
    assert.deepEqual(fake.opened, [dir], "Paseo was not asked to open it twice");
    assert.deepEqual(await names(fake), ["pocket-router"]);
    const text = (await remoteFile(/^space\.yaml$/))!;
    assert.equal(text.match(/pocket-router:/g)?.length, 1, "the space lists it once");
  } finally {
    stop();
  }
});

test("a name that differs is set through the Paseo CLI; when that fails the project stays and the answer says so", async () => {
  const { root, checkout } = area();
  const { ctx, fake, stop } = await setup({ projects: [] });
  try {
    const good = cli();
    const first = await createProject(ctx, fake.api(), { path: checkout("one"), name: "Pocket Router", space: "TST" }, { root, ...good });
    assert.equal(first.ok, true);
    assert.equal(first.name, "Pocket Router");
    assert.deepEqual(good.calls.map((args) => args.slice(0, 4)), [["project", "rename", first.project_id, "Pocket Router"]]);

    const bad = cli("daemon is not running");
    const second = await createProject(ctx, fake.api(), { path: checkout("two", "git@github.com:acme/two.git"), name: "Second" }, { root, ...bad });
    assert.equal(second.ok, true);
    assert.equal(second.name, "two");
    assert.match(second.note, /Could not name it «Second»: paseo project rename failed: daemon is not running/);
  } finally {
    stop();
  }
});

test("a folder that already is a Paseo project comes back as it is, its name untouched", async () => {
  const { root, checkout } = area();
  const dir = checkout("pocket-router");
  const { ctx, fake, stop } = await setup({ projects: [{ projectId: "prj_old", projectDisplayName: "Old name", projectKind: "git", projectRootPath: dir }] });
  const tools = cli();
  try {
    const answer = await createProject(ctx, fake.api(), { path: dir, name: "New name" }, { root, ...tools });
    assert.deepEqual([answer.ok, answer.existing, answer.project_id, answer.name], [true, true, "prj_old", "Old name"]);
    assert.match(answer.note, /named «Old name»; the name was left as it is/);
    assert.deepEqual(fake.opened, []);
    assert.deepEqual(tools.calls, []);
  } finally {
    stop();
  }
});

test("paths outside Development, relative ones, the root itself and links out of it are refused", async () => {
  const { root, checkout } = area();
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "dashboard-outside-")));
  sh(outside, "init", "--quiet");
  symlinkSync(outside, join(root, "link"));
  checkout("fine");
  const { ctx, fake, stop } = await setup({ projects: [] });
  try {
    const cases: [string, RegExp][] = [
      [outside, /is outside .*projects are only registered below it/],
      [root, /is outside/],
      [`${root}/../escape`, /is outside/],
      [join(root, "link"), /is outside/],
      [join(root, "link", "deeper"), /is outside/],
      ["pocket-router", /give an absolute path/],
      ["/Users/someone-else/Documents", /is outside/],
      [`${root}-sibling/fine`, /is outside/],
    ];
    for (const [path, error] of cases) {
      const answer = await createProject(ctx, fake.api(), { path, clone_url: "https://github.com/acme/x" }, { root });
      assert.equal(answer.ok, false, path);
      assert.match(answer.error, error, path);
      const check = await createCheck(ctx, fake.api(), { path }, { root });
      assert.match(check.error, error, path);
    }
    assert.deepEqual(fake.opened, []);
    assert.equal(existsSync(join(outside, "deeper")), false);
  } finally {
    stop();
  }
});

test("a folder that is not the top of a git checkout, or does not exist, is refused without a clone URL", async () => {
  const { root, checkout } = area();
  const plain = join(root, "plain");
  mkdirSync(plain);
  const repo = checkout("repo");
  mkdirSync(join(repo, "sub"));
  const { ctx, fake, stop } = await setup({ projects: [] });
  try {
    assert.match((await createProject(ctx, fake.api(), { path: plain }, { root })).error, /not the top folder of a git checkout/);
    assert.match((await createProject(ctx, fake.api(), { path: join(repo, "sub") }, { root })).error, /not the top folder of a git checkout/);
    assert.match((await createProject(ctx, fake.api(), { path: join(root, "missing") }, { root })).error, /does not exist; give clone_url/);
    assert.deepEqual(fake.opened, []);
  } finally {
    stop();
  }
});

test("a clone goes only into a missing or empty folder, from a URL git may be given", async () => {
  const { root, origin } = area();
  const url = origin();
  const full = join(root, "full");
  mkdirSync(full);
  writeFileSync(join(full, "keep.txt"), "mine");
  const empty = join(root, "empty");
  mkdirSync(empty);
  const file = join(root, "file");
  writeFileSync(file, "x");
  const { ctx, fake, stop } = await setup({ projects: [] });
  try {
    assert.match((await createProject(ctx, fake.api(), { path: full, clone_url: url }, { root })).error, /is not empty/);
    assert.match((await createProject(ctx, fake.api(), { path: file, clone_url: url }, { root })).error, /is a file/);
    for (const bad of ["ext::sh -c touch% /tmp/pwned", "-oProxyCommand=touch /tmp/pwned", "/srv/repos/core"]) {
      assert.match((await createProject(ctx, fake.api(), { path: join(root, "new"), clone_url: bad }, { root })).error, /not a clone URL/, bad);
    }
    assert.equal(existsSync(join(root, "new")), false);
    assert.equal(readFileSync(join(full, "keep.txt"), "utf8"), "mine");

    const deep = join(root, "deep", "er", "clone");
    const check = await createCheck(ctx, fake.api(), { path: deep, clone_url: url }, { root });
    assert.equal(check.error, "");
    assert.equal(check.clone, `clone ${url} there first`);
    assert.equal(existsSync(join(root, "deep")), false, "the check changes nothing");

    const into = await createProject(ctx, fake.api(), { path: empty, clone_url: url }, { root });
    assert.equal(into.error, "");
    assert.deepEqual([into.cloned, into.existing], [true, false]);
    assert.ok(existsSync(join(empty, ".git")));
    const missing = await createProject(ctx, fake.api(), { path: deep, clone_url: url }, { root });
    assert.equal(missing.error, "");
    assert.ok(existsSync(join(deep, ".git")));
    assert.deepEqual(fake.opened, [empty, deep]);
  } finally {
    stop();
  }
});

test("two calls for one clone share it: one clone, one project", async () => {
  const { root, origin } = area();
  const url = origin();
  const target = join(root, "shared");
  const { ctx, fake, stop } = await setup({ projects: [] });
  try {
    const [a, b] = await Promise.all([
      createProject(ctx, fake.api(), { path: target, clone_url: url }, { root }),
      createProject(ctx, fake.api(), { path: target, clone_url: url }, { root }),
    ]);
    assert.deepEqual([a.error, b.error], ["", ""]);
    assert.equal(a.project_id, b.project_id);
    assert.deepEqual(fake.opened, [target]);
    assert.equal((await names(fake)).length, 1);
  } finally {
    stop();
  }
});

test("the space is the one asked for, refused when it is unknown or the checkout has no remote, and listed once", async () => {
  const { root, checkout } = area();
  const { ctx, fake, sync, stop } = await setup({ projects: [] });
  try {
    const dir = checkout("lib", "https://github.com/acme/lib.git");
    const unknown = await createProject(ctx, fake.api(), { path: dir, space: "nope" }, { root });
    assert.match(unknown.error, /No single space matches «nope»/);
    assert.deepEqual(fake.opened, []);

    const bare = checkout("local-only", null);
    const noRemote = await createProject(ctx, fake.api(), { path: bare, space: "TST" }, { root });
    assert.match(noRemote.error, /has no origin remote/);
    const quiet = await createProject(ctx, fake.api(), { path: bare }, { root });
    assert.equal(quiet.ok, true);
    assert.equal(quiet.project, "");
    assert.match(quiet.note, /Not listed in a space \(no origin remote to list it by\)/);

    // core is listed in the space with its own remote already: the same remote reuses its key.
    const core = checkout("core-copy", "https://github.com/acme/core");
    const check = await createCheck(ctx, fake.api(), { path: core, name: "Core copy" }, { root });
    assert.match(check.space, /\(TST\), as core \(already listed\)$/);
    const listed = await createProject(ctx, fake.api(), { path: core }, { root });
    assert.deepEqual([listed.ok, listed.project], [true, "core"]);
    assert.deepEqual(Object.keys(sync().plan.space!.projects).sort(), ["core", "site"], "nothing was added to the space");
  } finally {
    stop();
  }
});

test("the read-back names the folder, the name, the space and whether it clones", async () => {
  const { root, checkout } = area();
  const dir = checkout("pocket-router");
  const { ctx, fake, stop } = await setup({ projects: [] });
  try {
    const check = await createCheck(ctx, fake.api(), { path: dir, name: "Pocket" }, { root });
    assert.equal(check.error, "");
    assert.equal(check.path, dir);
    assert.equal(check.name, "Pocket");
    assert.match(check.space, /\(TST\), as pocket-router$/);
    assert.equal(check.clone, "the existing checkout is used, no clone");
    assert.deepEqual(fake.opened, [], "a read-back creates nothing");
  } finally {
    stop();
  }
});

test("a name that would read as a CLI option is refused, and a folder holding the clone of the same URL is registered, not refused", async () => {
  const { root, origin, checkout } = area();
  const url = origin();
  const { ctx, fake, stop } = await setup({ projects: [] });
  try {
    for (const name of ["--help", "-x"]) {
      const answer = await createProject(ctx, fake.api(), { path: checkout(`n${name.length}`), name }, { root });
      assert.match(answer.error, /cannot start with a dash/, name);
    }
    assert.deepEqual(fake.opened, []);

    // A clone an earlier call finished but whose registration failed: the same call again registers it.
    const target = join(root, "half");
    execFileSync("git", ["clone", "--quiet", url, target], { stdio: "ignore" });
    const again = await createProject(ctx, fake.api(), { path: target, clone_url: url }, { root });
    assert.deepEqual([again.ok, again.error, again.existing], [true, "", false]);
    assert.deepEqual(fake.opened, [target]);
    // A folder an interrupted clone left, with origin set and no commit, is not registered as cloned.
    const stub = join(root, "stub");
    mkdirSync(stub);
    sh(stub, "init", "--quiet", "-b", "main");
    sh(stub, "remote", "add", "origin", url);
    assert.match((await createProject(ctx, fake.api(), { path: stub, clone_url: url }, { root })).error, /is not empty/);
    assert.deepEqual(fake.opened, [target]);
    // Another repository's checkout in that folder stays a refusal.
    const other = checkout("other", "https://github.com/acme/else.git");
    assert.match((await createProject(ctx, fake.api(), { path: other, clone_url: url }, { root })).error, /is not empty/);
  } finally {
    stop();
  }
});
