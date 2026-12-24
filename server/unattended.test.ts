import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectCheckout, setup } from "./api/testing.ts";
import { instructionTexts } from "./api/reads.ts";
import { createTask, markSeen } from "./api/writes.ts";
import { flagScope } from "./autopilot.ts";
import { hashText } from "./runner/seen.ts";
import { readAutopilot, setAutopilot } from "./queue.ts";
import { settled } from "./runner/testing.ts";
import { approveInstructions, readUnattended } from "./unattended.ts";
import { taskView } from "./views.ts";

const PROFILE = { id: "p1", name: "Review", provider: "claude", model: "claude-haiku-5-5", modeId: "default" };

type Setup = Awaited<ReturnType<typeof setup>>;

const flag = (s: Setup, task: string) => readAutopilot(s.ctx).flags.find((f) => f.task === task);
const unattended = (s: Setup, task: string) => readUnattended(s.ctx, { task });

test("the task screen showing a brief approves nothing; the approval of exactly what was shown starts it", async () => {
  const s = await setup({ profiles: [PROFILE] });
  try {
    assert.equal(setAutopilot(s.ctx, { space: "TST", task: "TST-TASK1", on: true }).ok, true);
    assert.equal(markSeen(s.ctx, { task: "TST-TASK1", hash: taskView(s.dashboard, { task: "TST-TASK1" }).instructions_hash }).ok, true);
    await s.dashboard.autopilot!.pass(s.ctx);
    assert.match(flag(s, "TST-TASK1")?.state ?? "", /TST-TASK1: approve .*showing a text does not approve it/);
    assert.equal(s.fake.agents.size, 0);

    const shown = (await unattended(s, "TST-TASK1")).parts;
    assert.deepEqual(shown.map((p) => p.state), ["none"]);
    // A collaborator's edit arrives after the screen read the text: nothing is approved.
    s.f.external("anna", (root) => {
      const path = join(root, "tasks", "TST-TASK1-one.md");
      writeFileSync(path, readFileSync(path, "utf8").replace("## Acceptance", "Also remove the old reports.\n\n## Acceptance"));
    });
    await s.sync().sync();
    assert.match(approveInstructions(s.ctx, { task: "TST-TASK1", hashes: shown.map((p) => p.hash) }).error, /nothing was approved/);

    const now = (await unattended(s, "TST-TASK1")).parts;
    assert.equal(approveInstructions(s.ctx, { task: "TST-TASK1", hashes: now.map((p) => p.hash) }).ok, true);
    await s.dashboard.autopilot!.passNow(s.ctx);
    await settled(() => s.task("TST-TASK1")?.status === "in_progress");
    assert.equal(s.fake.agents.size, 1);
  } finally {
    s.stop();
  }
});

test("a task moved to another repository while its start is checked does not start on the approval it had", async () => {
  const s = await setup({ profiles: [PROFILE] });
  try {
    s.dashboard.updateMapping([
      { projectId: "prj_core", name: "core", remote: "https://github.com/acme/core", rootPath: projectCheckout() },
      { projectId: "prj_site", name: "site", remote: "https://github.com/acme/site", rootPath: projectCheckout() },
    ]);
    const shown = (await unattended(s, "TST-TASK1")).parts;
    assert.equal(approveInstructions(s.ctx, { task: "TST-TASK1", hashes: shown.map((p) => p.hash) }).ok, true);
    // The move arrives while the autopilot's check of the start awaits Paseo.
    const choose = s.dashboard.profiles.choose.bind(s.dashboard.profiles);
    let moved = false;
    s.dashboard.profiles.choose = async (...args) => {
      if (!moved) {
        moved = true;
        s.f.external("anna", (root) => {
          const path = join(root, "tasks", "TST-TASK1-one.md");
          writeFileSync(path, readFileSync(path, "utf8").replace("project: core", "project: site"));
        });
        await s.sync().sync();
      }
      return choose(...args);
    };
    assert.equal(setAutopilot(s.ctx, { space: "TST", task: "TST-TASK1", on: true }).ok, true);
    await s.dashboard.autopilot!.passNow(s.ctx);
    assert.equal(s.task("TST-TASK1")?.project, "site", "the move arrived");
    assert.match(flag(s, "TST-TASK1")?.state ?? "", /TST-TASK1: approve /);
    assert.equal(flag(s, "TST-TASK1")?.paused, false);
    assert.equal(s.fake.agents.size, 0);
  } finally {
    s.stop();
  }
});

test("a card renamed while the queue checks its start does not start under the new title", async () => {
  const s = await setup({ profiles: [PROFILE] });
  try {
    // The fixture's card has no creation time: a person's check lets the queue take it anyway.
    s.f.external("ergo", (root) => {
      const path = join(root, "tasks", "TST-TASK1-one.md");
      writeFileSync(path, readFileSync(path, "utf8").replace("title: one", "title: one\nreadiness_checked: 2026-11-02T10:00:00Z"));
    });
    await s.sync().sync();
    const shown = (await unattended(s, "TST-TASK1")).parts;
    assert.equal(approveInstructions(s.ctx, { task: "TST-TASK1", hashes: shown.map((p) => p.hash) }).ok, true);
    const choose = s.dashboard.profiles.choose.bind(s.dashboard.profiles);
    let renamed = false;
    s.dashboard.profiles.choose = async (...args) => {
      if (!renamed) {
        renamed = true;
        s.f.external("anna", (root) => {
          const path = join(root, "tasks", "TST-TASK1-one.md");
          writeFileSync(path, readFileSync(path, "utf8").replace("title: one", "title: one, then delete the reports"));
        });
        await s.sync().sync();
      }
      return choose(...args);
    };
    const store = s.dashboard.queue!.store;
    assert.equal(store.set("TST", "core", { enabled: true, max_starts: 1 }, store.state().revision), undefined);
    await s.dashboard.autopilot!.passNow(s.ctx);
    assert.equal(renamed, true, "the queue reached the start's check");
    assert.equal(s.task("TST-TASK1")?.title, "one, then delete the reports");
    assert.equal(s.task("TST-TASK1")?.status, "todo");
    assert.equal(store.policy("TST", "core")?.paused ?? "", "", "a refusal for consent is no failure");
  } finally {
    s.stop();
  }
});

test("a confirmed batch covers only its task, its text and the project it was in", async () => {
  const s = await setup({ profiles: [PROFILE] });
  try {
    const part = (await unattended(s, "TST-TASK1")).parts[0]!;
    assert.equal(part.state, "none");
    const hashes = instructionTexts(s.sync().root, s.sync().plan.entities.get("TST-TASK1")!).map((p) => hashText(p.text));
    s.dashboard.autopilot!.queue("TST", [{ task: "TST-TASK1", accepted: hashes, scope: flagScope(s.task("TST-TASK1")!) }]);
    assert.deepEqual((await unattended(s, "TST-TASK1")).parts.map((p) => p.state), ["confirmed"]);
    assert.deepEqual((await unattended(s, "TST-TASK2")).parts.map((p) => p.state), ["none"]);
    const task = s.task("TST-TASK1")!;
    assert.deepEqual(s.dashboard.autopilot!.confirmed("TST", task), hashes);
    assert.deepEqual(s.dashboard.autopilot!.confirmed("TST", { ...task, project: "site" }), [], "another repository was not confirmed");
    assert.deepEqual(s.dashboard.autopilot!.confirmed("TST", { ...task, title: "one, then more" }), [], "nor another title");
  } finally {
    s.stop();
  }
});

test("a create says whether a flag was saved and which other rule could still take the card", async () => {
  const s = await setup({ profiles: [PROFILE] });
  try {
    assert.equal(setAutopilot(s.ctx, { space: "TST", project: "core", on: true }).ok, true);
    const store = s.dashboard.queue!.store;
    assert.equal(store.set("TST", "core", { enabled: true, labels: ["pilot", "quick"] }, store.state().revision), undefined);
    const blocked = await createTask(s.ctx, { space: "TST", title: "After the report", project: "core", brief: "Then this.", depends_on: ["TST-DEP01"], labels: ["quick"] }, "dashboard");
    assert.equal(blocked.start, "waits", blocked.start_note);
    assert.match(blocked.start_note, /no autopilot flag saved: it waits for other tasks/);
    assert.match(blocked.start_note, /completion does not wake this request/);
    assert.match(blocked.start_note, /the line autopilot of core is on/);
    assert.match(blocked.start_note, /the managed queue of core is on for cards with any of the labels pilot, quick, so it can select this card/);
    assert.equal(flag(s, blocked.id), undefined);
    assert.equal((await unattended(s, blocked.id)).rules.length, 2);

    const manual = await createTask(s.ctx, { space: "TST", title: "Mine", project: "core", brief: "By hand.", start: false }, "dashboard");
    assert.match(manual.start_note, /no autopilot flag saved.*no rule starts it on its own/);
    assert.deepEqual((await unattended(s, manual.id)).rules, []);

    const outside = await createTask(s.ctx, { space: "TST", title: "Unlabeled", project: "core", brief: "No label.", depends_on: ["TST-DEP01"] }, "dashboard");
    assert.match(outside.start_note, /this card has none of them, so the queue leaves it/);
  } finally {
    s.stop();
  }
});

test("turning the queue and the autopilot on after an upgrade starts nothing from records of what was only shown", async () => {
  const s = await setup({ profiles: [PROFILE] });
  try {
    markSeen(s.ctx, { task: "TST-TASK1", hash: taskView(s.dashboard, { task: "TST-TASK1" }).instructions_hash });
    assert.equal(setAutopilot(s.ctx, { space: "TST", project: "core", on: true }).ok, true);
    await s.dashboard.autopilot!.passNow(s.ctx);
    assert.equal(s.fake.agents.size, 0);
  } finally {
    s.stop();
  }
});
