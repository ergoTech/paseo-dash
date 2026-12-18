import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { danglingRun, holdsTask } from "../shared/model.ts";
import { getTask } from "./api/reads.ts";
import { setup } from "./api/testing.ts";
import { danglingReleaseOn, DANGLING_RELEASE_FILE, releaseDangling, writeDanglingReleaseSettings } from "./dangling-release.ts";
import { listEvents } from "./events.ts";
import { readOverview } from "./overview.ts";
import { planProblems } from "./plan/load.ts";
import type { Operation } from "./sync/ops.ts";
import { ForgeCli } from "./tracker/forge.ts";
import { taskView } from "./views.ts";

const HAND_EDIT = (status: string, extra = "") =>
  `---\nid: TST-FX001\ntype: task\ntitle: Fix flaky login test\nstatus: ${status}\nproject: core\nfeature: "[[TST-FEAT1-login]]"\nrun_id: r-hand\nrun_by: ergo\nrun_host: ergo-mbp\nrun_branch: task/fx001\nrun_started: 2026-12-10T08:00:00.000Z\n${extra}---\n\n## Brief\n\nDo it.\n\n## Acceptance\n\n- [x] first\n- [x] second\n`;

/** A hub set the card done by hand and left its run open; this Mac has the run's record unless `record` is false. */
async function dangling(status: "done" | "canceled" = "done", options: { record?: boolean; calls?: string[] } = {}) {
  const forge = new ForgeCli(async (command, args) => {
    options.calls?.push(`${command} ${args.join(" ")}`);
    return { code: 0, stdout: "[]" };
  });
  const s = await setup(undefined, { prs: { forge } });
  s.f.external("ergo", (root) => writeFileSync(join(root, "tasks", "TST-FX001-fix-flaky-login-test.md"), HAND_EDIT(status)));
  await s.sync().sync();
  if (options.record !== false) {
    s.dashboard.runs!.put({ run_id: "r-hand", space: "TST", task: "TST-FX001", project: "core", projectId: "prj_core", branch: "task/fx001", started: "2026-12-10T08:00:00.000Z", attempts: [], claim: "won", activity: "stopped", activityAt: "2026-12-10T09:00:00.000Z", agentId: "a-hand" });
  }
  return s;
}
const flag = (s: Awaited<ReturnType<typeof setup>>, enabled: boolean) => assert.equal(writeDanglingReleaseSettings(s.dashboard, { enabled }).ok, true);
const needsOf = (s: Awaited<ReturnType<typeof setup>>) => readOverview(s.dashboard, {}).needs_you.filter((n) => n.task === "TST-FX001");

test("holdsTask is a live run on a task in progress or review; danglingRun one left on a done or canceled task", () => {
  const live = { run_id: "r-1", run_ended: undefined };
  for (const status of ["in_progress", "review"] as const) assert.deepEqual([holdsTask({ ...live, status }), danglingRun({ ...live, status })], [true, false]);
  for (const status of ["done", "canceled"] as const) assert.deepEqual([holdsTask({ ...live, status }), danglingRun({ ...live, status })], [false, true]);
  assert.deepEqual([holdsTask({ run_id: "r-1", run_ended: "2026-12-10T00:00:00.000Z", status: "done" }), danglingRun({ run_id: "r-1", run_ended: "2026-12-10T00:00:00.000Z", status: "done" })], [false, false]);
  assert.deepEqual([holdsTask({ run_id: undefined, run_ended: undefined, status: "in_progress" }), danglingRun({ run_id: undefined, run_ended: undefined, status: "done" })], [false, false]);
});

for (const status of ["done", "canceled"] as const) {
  test(`a ${status} card with an open run is no need, no running work, shows no release, and has a plan problem`, async () => {
    const s = await dangling(status);
    try {
      const task = s.task("TST-FX001")!;
      assert.deepEqual([task.status, danglingRun(task)], [status, true]);
      const overview = readOverview(s.dashboard, {});
      assert.deepEqual(needsOf(s), []);
      assert.ok(!overview.running.some((r) => r.task === "TST-FX001"), "not among the running");
      const view = taskView(s.dashboard, { task: "TST-FX001" });
      assert.deepEqual([view.actions.release, view.actions.continue, view.actions.landed_done, view.run, view.wait], [false, false, false, null, null]);
      const read = getTask(s.ctx, { task: "TST-FX001" });
      assert.equal(read.error, "");
      assert.deepEqual([read.status, read.activity, read.held_by, read.host], [status, "", "", ""]);
      const problems = planProblems(s.sync().plan).filter((p) => p.path.includes("FX001"));
      assert.equal(problems.length, 1);
      assert.match(problems[0]!.reason, new RegExp(`TST-FX001 is ${status} but its run r-hand is not ended`));
    } finally {
      s.stop();
    }
  });
}

test("a task in review with the same open run still is a need and shows release (the status decides)", async () => {
  const s = await dangling("done");
  try {
    s.f.external("ergo", (root) => writeFileSync(join(root, "tasks", "TST-FX001-fix-flaky-login-test.md"), HAND_EDIT("review")));
    await s.sync().sync();
    const task = s.task("TST-FX001")!;
    assert.deepEqual([holdsTask(task), danglingRun(task)], [true, false]);
    assert.equal(taskView(s.dashboard, { task: "TST-FX001" }).actions.release, true);
    assert.deepEqual(planProblems(s.sync().plan).filter((p) => p.path.includes("FX001")), []);
  } finally {
    s.stop();
  }
});

test("the PR/MR check asks no forge about done and canceled cards", async () => {
  for (const status of ["done", "canceled"] as const) {
    const calls: string[] = [];
    const s = await dangling(status, { calls });
    try {
      await s.dashboard.prs.checkAll();
      await s.dashboard.prs.check({ sync: s.sync(), mapping: { core: "prj_core" } }, s.task("TST-FX001")!);
      assert.deepEqual(calls.filter((c) => c.includes("fx001") || c.includes("FX001")), [], `${status}: nothing asked for the card`);
    } finally {
      s.stop();
    }
  }
  // The same pass does ask for a card in review: the test would show a forge that is never reached.
  const calls: string[] = [];
  const s = await dangling("done", { calls });
  try {
    s.f.external("ergo", (root) => writeFileSync(join(root, "tasks", "TST-FX001-fix-flaky-login-test.md"), HAND_EDIT("review")));
    await s.sync().sync();
    await s.dashboard.prs.checkAll();
    assert.ok(calls.length > 0, "a review card with a run is asked for");
  } finally {
    s.stop();
  }
});

test("with the switch off this Mac writes nothing; the switch is off unless a valid file turns it on", async () => {
  const s = await dangling();
  try {
    assert.equal(danglingReleaseOn(s.dashboard.dataDir), false);
    assert.deepEqual((await releaseDangling(s.dashboard)).released, []);
    await s.sync().sync();
    const file = await s.remoteFile(/FX001/);
    assert.ok(!/run_ended/.test(file ?? ""), "the plan file is as the hub left it");
    assert.equal(s.task("TST-FX001")!.run_ended, undefined);
    assert.deepEqual(listEvents(s.dashboard, { history: true }).events, []);
    // A file that cannot be read is off as well.
    writeFileSync(join(s.dashboard.dataDir, DANGLING_RELEASE_FILE), "{ not json");
    assert.equal(danglingReleaseOn(s.dashboard.dataDir), false);
    writeFileSync(join(s.dashboard.dataDir, DANGLING_RELEASE_FILE), JSON.stringify({ version: 1, enabled: "yes" }));
    assert.equal(danglingReleaseOn(s.dashboard.dataDir), false);
  } finally {
    s.stop();
  }
});

for (const status of ["done", "canceled"] as const) {
  test(`with the switch on this Mac ends the open run of a ${status} card: run_ended is written, the status stays, an event and a log line say it`, async () => {
    const s = await dangling(status);
    try {
      flag(s, true);
      await s.sync().sync();
      const before = await s.remoteFile(/FX001/);
      const lines: string[] = [];
      const pass = await releaseDangling(s.dashboard, () => new Date("2026-12-18T10:00:00.000Z"), (line) => lines.push(line));
      assert.deepEqual(pass.released, ["TST-FX001"]);
      assert.match(lines.join("\n"), /ended run r-hand of TST-FX001/);
      const after = await s.remoteFile(/FX001/);
      const changed = (a: string, b: string) => {
        const was = new Set(a.split("\n"));
        const now = new Set(b.split("\n"));
        return [...b.split("\n").filter((l) => !was.has(l)), ...a.split("\n").filter((l) => !now.has(l))];
      };
      // The plan's own stamp of every edit (`updated`) moves with it; no other line of the card does.
      assert.deepEqual(changed(before!, after!).filter((l) => !l.startsWith("updated:")), ["run_ended: 2026-12-18T10:00:00.000Z"]);
      assert.match(after!, new RegExp(`status: ${status}`));
      const task = s.task("TST-FX001")!;
      assert.deepEqual([task.status, task.run_ended, danglingRun(task)], [status, "2026-12-18T10:00:00.000Z", false]);
      assert.deepEqual(planProblems(s.sync().plan).filter((p) => p.path.includes("FX001")), []);
      const events = listEvents(s.dashboard, { history: true }).events;
      assert.deepEqual(events.map((e) => [e.kind, e.task_id, e.chat_id, e.status, e.unread]), [["released", "TST-FX001", "a-hand", status, false]]);
      // Nothing more to do on the next pass.
      assert.deepEqual((await releaseDangling(s.dashboard)).released, []);
      assert.equal(listEvents(s.dashboard, { history: true }).events.length, 1);
    } finally {
      s.stop();
    }
  });
}

test("a Mac without the run's record leaves it open; so does a run of another space's task", async () => {
  const s = await dangling("done", { record: false });
  try {
    flag(s, true);
    assert.deepEqual((await releaseDangling(s.dashboard)).released, []);
    s.dashboard.runs!.put({ run_id: "r-hand", space: "OTH", task: "TST-FX001", project: "core", projectId: "prj_core", branch: "x", started: "2026-12-10T08:00:00.000Z", attempts: [], claim: "won", activity: "stopped", activityAt: "2026-12-10T09:00:00.000Z" });
    assert.deepEqual((await releaseDangling(s.dashboard)).released, []);
    assert.equal(s.task("TST-FX001")!.run_ended, undefined);
    assert.equal(planProblems(s.sync().plan).filter((p) => p.path.includes("FX001")).length, 1, "the plan problem stays");
  } finally {
    s.stop();
  }
});

test("a card reopened, or taken by another run, before the write is not touched", async () => {
  const s = await dangling("done");
  try {
    const sync = s.sync();
    const release = (extra: Partial<Extract<Operation, { kind: "release" }>>): Operation => ({ op_id: `op-${Math.random()}`, kind: "release", id: "TST-FX001", run_id: "r-hand", to: "done", expect_status: "done", at: "2026-12-18T10:00:00.000Z", ...extra });
    // The status the pass saw is no longer the card's: refused, nothing written.
    const stale = release({ to: "canceled", expect_status: "canceled" });
    const first = await sync.record([stale]).outcomes;
    assert.equal(first.get(stale.op_id)?.status, "refused");
    assert.match(String((first.get(stale.op_id) as { reason?: string }).reason), /is now done, not canceled/);
    // Another run's id: the old rule of release.
    const other = release({ run_id: "r-other" });
    assert.equal((await sync.record([other]).outcomes).get(other.op_id)?.status, "refused");
    assert.equal(s.task("TST-FX001")!.run_ended, undefined);
    assert.equal(s.task("TST-FX001")!.status, "done");
    // A release of the button, with no status to expect, behaves as before: it sets the status it names.
    const button = release({ to: "todo" });
    delete (button as { expect_status?: string }).expect_status;
    assert.equal((await sync.record([button]).outcomes).get(button.op_id)?.status, "applied");
    assert.deepEqual([s.task("TST-FX001")!.status, danglingRun(s.task("TST-FX001")!)], ["todo", false]);
  } finally {
    s.stop();
  }
});

test("the dashboard's data folder keeps the switch beside the others", async () => {
  const s = await dangling();
  try {
    mkdirSync(s.dashboard.dataDir, { recursive: true });
    assert.equal(existsSync(join(s.dashboard.dataDir, DANGLING_RELEASE_FILE)), false, "no file until the owner turns it on");
    flag(s, true);
    assert.equal(danglingReleaseOn(s.dashboard.dataDir), true);
    flag(s, false);
    assert.equal(danglingReleaseOn(s.dashboard.dataDir), false);
  } finally {
    s.stop();
  }
});

test("the sync pass ends it when the switch is on, and leaves a dangling card out of the autopilot's busy check", async () => {
  const s = await dangling("done");
  try {
    await s.dashboard.syncAll();
    assert.equal(s.task("TST-FX001")!.run_ended, undefined, "switch off: the pass writes nothing");
    flag(s, true);
    await s.dashboard.syncAll();
    assert.equal(typeof s.task("TST-FX001")!.run_ended, "string");
    assert.equal(s.task("TST-FX001")!.status, "done");
    assert.match((await s.remoteFile(/FX001/)) ?? "", /run_ended: /);
  } finally {
    s.stop();
  }
});

test("a todo card with an open run is no hold, has a plan problem and keeps its release", async () => {
  const s = await dangling("done");
  try {
    s.f.external("ergo", (root) => writeFileSync(join(root, "tasks", "TST-FX001-fix-flaky-login-test.md"), HAND_EDIT("todo")));
    await s.sync().sync();
    assert.equal(taskView(s.dashboard, { task: "TST-FX001" }).actions.release, true);
    assert.equal(planProblems(s.sync().plan).filter((p) => p.path.includes("FX001")).length, 1);
    flag(s, true);
    assert.deepEqual((await releaseDangling(s.dashboard)).released, [], "only done and canceled cards are ended here");
  } finally {
    s.stop();
  }
});
