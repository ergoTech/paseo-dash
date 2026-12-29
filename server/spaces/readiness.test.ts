import "../../scripts/test-tmp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { putPerson } from "../api/team.ts";
import { projectCheckout, setup } from "../api/testing.ts";
import { createTask } from "../api/writes.ts";
import type { FakePaseoOptions } from "../runner/testing.ts";
import type { Shell } from "./github.ts";
import { addProject, updateProject } from "./projects.ts";
import { projectReadiness } from "./readiness.ts";

/** TST from the API fixture and a second space OTH, each with its own people and a `core` line. */
async function twoSpaces(paseo?: FakePaseoOptions) {
  const s = await setup(paseo);
  const remote = join(mkdtempSync(join(tmpdir(), "dashboard-ready-")), "plan.git");
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", remote]);
  await s.dashboard.addSpace({ remote, key: "OTH", name: "Other" });
  const made = [
    await addProject(s.ctx, { space: "OTH", key: "core", remote: "https://github.com/acme/core", trunk: "main" }),
    await putPerson(s.ctx, { space: "TST", key: "anna", emails: [], gitlab: [] }),
    await putPerson(s.ctx, { space: "OTH", key: "boris", emails: [], gitlab: [] }),
  ];
  for (const answer of made) assert.equal(answer.ok, true, answer.error);
  return s;
}

const NOT_LOGGED_IN = "not logged in, token=abcdef123456";

test("create: the assignee is a person of the task's own space, written by the create itself", async () => {
  const s = await twoSpaces();
  try {
    const assigneeOf = (space: string, id: string) => (s.dashboard.spaces.get(space)!.sync.plan.entities.get(id)?.entity as { assignee?: string }).assignee;
    const owned = await createTask(s.ctx, { space: "TST", title: "Owned", project: "core", assignee: "anna" });
    assert.equal(owned.ok, true, owned.error);
    assert.equal(assigneeOf("TST", owned.id), "anna");

    const count = () => [...s.dashboard.spaces.values()].map((e) => e.sync.plan.entities.size).join();
    const before = count();
    const foreign = await createTask(s.ctx, { space: "OTH", title: "Wrong person", project: "core", assignee: "anna" });
    assert.equal(foreign.ok, false);
    assert.match(foreign.error, /No person «anna»; people of Other: boris\. Nothing was created\./);
    assert.equal(count(), before, "a refused assignee leaves no task behind");

    const draft = await createTask(s.ctx, { space: "OTH", title: "Nobody's draft" });
    assert.equal(draft.ok, true, draft.error);
    assert.equal(draft.status, "inbox");
    assert.equal(assigneeOf("OTH", draft.id), undefined);
  } finally {
    s.stop();
  }
});

test("create with an unavailable provider keeps the assignee and starts nothing", async () => {
  const s = await twoSpaces({ providerError: NOT_LOGGED_IN });
  try {
    const made = await createTask(s.ctx, { space: "TST", title: "Waits for a provider", project: "core", assignee: "anna" }, "dashboard");
    assert.equal(made.ok, true, made.error);
    assert.equal(made.start, "queued", made.start_note);
    await s.dashboard.autopilot!.pass(s.ctx, true);
    assert.equal((s.task(made.id) as { assignee?: string }).assignee, "anna");
    assert.equal(s.task(made.id)!.status, "todo");
    assert.equal(s.fake.agents.size, 0);
  } finally {
    s.stop();
  }
});

test("readiness: four separate answers, one GET to the forge, nothing pushed or launched, no secret returned", async () => {
  const s = await twoSpaces();
  try {
    const asked: string[] = [];
    const shell: Shell = async (command, args) => {
      asked.push([command, ...args].join(" "));
      return { code: 1, stdout: "", stderr: "HTTP 401: Bad credentials https://user:hunter2secret@github.com" };
    };
    const tip = () => execFileSync("git", ["ls-remote", s.dashboard.spaces.get("TST")!.record.remote], { encoding: "utf8" });
    await s.sync().sync();
    const before = tip();
    const calls = s.fake.calls.length;
    s.fake.options.projects = [{ projectId: "prj_core", projectDisplayName: "core", projectKind: "git", projectRootPath: projectCheckout() }];
    s.fake.options.providerError = NOT_LOGGED_IN;

    const answer = await projectReadiness(s.ctx, s.fake.api(), { space: "tst", project: "core" }, shell);
    assert.equal(answer.error, "");
    assert.deepEqual(
      answer.checks.map((c) => [c.check, c.state]),
      [["plan", "ok"], ["mapping", "ok"], ["provider", "problem"], ["forge", "problem"]],
    );
    assert.deepEqual(asked, ["gh api repos/acme/core"]);
    assert.doesNotMatch(JSON.stringify(answer), /hunter2secret|abcdef123456/);
    assert.equal(tip(), before);
    assert.equal(s.fake.calls.length, calls, "no workspace or agent was asked for");

    delete s.fake.options.providerError;
    const unmapped = await projectReadiness(s.ctx, s.fake.api(), { space: "TST", project: "site" }, async () => ({ code: 0, stdout: "{}", stderr: "" }));
    assert.deepEqual(
      unmapped.checks.map((c) => c.state),
      ["ok", "problem", "ok", "ok"],
    );
    const offline = await projectReadiness(s.ctx, s.fake.api(), { space: "TST", project: "core" }, async () => ({ code: 1, stdout: "", stderr: "" }));
    assert.equal(offline.checks.at(-1)!.state, "unknown", "a forge that did not answer is not a fault to fix");
    assert.match((await projectReadiness(s.ctx, s.fake.api(), { space: "OTH", project: "site" }, shell)).error, /has no line site/);
  } finally {
    s.stop();
  }
});

test("readiness: unsent changes are not confirmed by an earlier push, and a sync error stays a problem", async () => {
  const s = await twoSpaces();
  try {
    await s.settle();
    const state = s.sync().state;
    assert.ok(state.lastFetchOk && state.lastPushOk);
    const plan = async () => (await projectReadiness(s.ctx, s.fake.api(), { space: "TST", project: "core" }, async () => ({ code: 0, stdout: "{}", stderr: "" }))).checks[0]!;
    assert.equal((await plan()).state, "ok");

    // As SpaceSync leaves a push rejected past its deadline.
    state.pending = 1;
    state.error = undefined;
    const waiting = await plan();
    assert.equal(waiting.state, "unknown");
    assert.ok(waiting.detail.includes(`last pushed ${state.lastPushOk}`), waiting.detail);
    assert.match(waiting.detail, /1 change\(s\) wait to be pushed/);

    state.error = "push failed for https://user:hunter2secret@example.com/plan.git";
    const failed = await plan();
    assert.equal(failed.state, "problem");
    assert.doesNotMatch(failed.detail, /hunter2secret/);
  } finally {
    s.stop();
  }
});

test("readiness: a forge refusal is told from a limit, a transient failure and a bare 403", async () => {
  const s = await twoSpaces();
  try {
    const forgeRow = async (stderr: string) => {
      let asks = 0;
      const answer = await projectReadiness(s.ctx, s.fake.api(), { space: "TST", project: "core" }, async () => (asks++, { code: 1, stdout: "", stderr }));
      assert.equal(asks, 1, "no extra probe");
      return answer.checks.at(-1)!;
    };
    for (const stderr of [
      "HTTP 403: Forbidden",
      "glab: 403 Forbidden (HTTP 403)",
      "gh: Resource not accessible by personal access token (HTTP 403)",
      "gh: Resource protected by organization SAML enforcement. (HTTP 403)\nSee https://docs.github.com",
      "gh: Forbidden (HTTP 403)",
      "gh: The organization has enabled OAuth App access restrictions (HTTP 403)",
      "gh: The organization has an IP allow list enabled, and your address is not permitted (HTTP 403)",
      "gh: `acme` forbids access via a personal access token (classic). (HTTP 403)",
      "GET https://gitlab.com/api/v4/projects/acme%2Fauth-proxy: 401 {message: 401 Unauthorized}",
    ]) {
      assert.equal((await forgeRow(stderr)).state, "problem", stderr);
    }
    for (const stderr of [
      "HTTP 403",
      "gh: API rate limit exceeded for user ID 1. (HTTP 403)",
      "HTTP 403: Forbidden\nYou have exceeded a secondary rate limit.",
      "glab: 403 Forbidden - temporarily blocked (HTTP 403)",
      "proxyconnect tcp: 403 Forbidden",
      "HTTP 502: Bad Gateway",
      "Get https://gitlab.com/api/v4/projects/acme/api-404: i/o timeout",
      "",
    ]) {
      assert.equal((await forgeRow(stderr)).state, "unknown", stderr);
    }
    // A name the forge quotes is not evidence of anything between here and it.
    for (const org of ["acme", "cloudflare", "acme-proxy", "ratelimit", "temporary.captcha"]) {
      const refusal = `gh: \`${org}\` forbids access via a personal access token (classic). (HTTP 403)`;
      const row = await forgeRow(refusal);
      assert.equal(row.state, "problem", org);
      assert.ok(row.detail.endsWith(refusal), row.detail);
      for (const limit of ["You have exceeded a secondary rate limit.", "Blocked by Cloudflare.", "proxyconnect tcp: EOF", "Temporarily unavailable."]) {
        assert.equal((await forgeRow(`${refusal}\n${limit}`)).state, "unknown", `${org}: ${limit}`);
      }
    }
    for (const org of ["Acme", "Cloudflare", "Acme Proxy"]) {
      const refusal = `gh: The '${org}' organization forbids access via a fine-grained personal access tokens if the token's lifetime is greater than 366 days. (HTTP 403)`;
      assert.equal((await forgeRow(refusal)).state, "problem", org);
      assert.equal((await forgeRow(`${refusal}\nBlocked by Cloudflare.`)).state, "unknown", org);
    }
    assert.equal((await forgeRow("403 Forbidden (Cloudflare Ray ID: 8a1b)")).state, "unknown");

    const secret = await forgeRow("HTTP 403: Forbidden https://user:hunter2secret@github.com\ntoken=abcdef123456");
    assert.equal(secret.state, "problem");
    assert.match(secret.detail, /403: Forbidden/);
    assert.doesNotMatch(secret.detail, /hunter2secret|abcdef123456/);
  } finally {
    s.stop();
  }
});

test("readiness: with two GitLab hosts each answer keeps its own host, and either success is enough", async () => {
  const s = await twoSpaces();
  try {
    const added = await addProject(s.ctx, { space: "TST", key: "lab", remote: "git@git-ssh.example.com:acme/lab.git", trunk: "main" });
    assert.equal(added.ok, true, added.error);
    const set = await updateProject(s.ctx, { space: "TST", project: "lab", web_host: "git.example.com" });
    assert.equal(set.ok, true, set.error);
    const forgeRow = async (answers: Record<string, string | null>) => {
      const asked: string[] = [];
      const answer = await projectReadiness(s.ctx, s.fake.api(), { space: "TST", project: "lab" }, async (_command, args) => {
        const host = args[2]!;
        asked.push(host);
        const stderr = answers[host];
        return { code: stderr === null ? 0 : 1, stdout: "{}", stderr: stderr ?? "" };
      });
      return { ...answer.checks.at(-1)!, asked };
    };
    const refused = "HTTP 401 Unauthorized token=abcdef123456";
    const late = "dial tcp https://user:hunter2secret@git.example.com: i/o timeout";
    for (const [first, second] of [
      [refused, late],
      [late, refused],
    ] as const) {
      const row = await forgeRow({ "git-ssh.example.com": first, "git.example.com": second });
      assert.equal(row.state, "problem");
      const [one, two] = row.detail.split("; ");
      assert.match(one!, /on git-ssh\.example\.com: /);
      assert.match(one!, first === refused ? /401 Unauthorized/ : /i\/o timeout/);
      assert.match(two!, /^on git\.example\.com: /);
      assert.match(two!, second === refused ? /401 Unauthorized/ : /i\/o timeout/);
      assert.doesNotMatch(row.detail, /hunter2secret|abcdef123456/);
    }
    assert.equal((await forgeRow({ "git-ssh.example.com": late, "git.example.com": late })).state, "unknown");
    const second = await forgeRow({ "git-ssh.example.com": refused, "git.example.com": null });
    assert.equal(second.state, "ok");
    assert.deepEqual(second.asked, ["git-ssh.example.com", "git.example.com"]);
    const first = await forgeRow({ "git-ssh.example.com": null, "git.example.com": refused });
    assert.equal(first.state, "ok");
    assert.deepEqual(first.asked, ["git-ssh.example.com"]);
  } finally {
    s.stop();
  }
});
