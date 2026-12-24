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
import { addProject } from "./projects.ts";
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
