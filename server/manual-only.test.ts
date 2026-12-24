import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { projectCheckout, setup, NOW } from "./api/testing.ts";
import { createTask, markSeen, releaseTask, setManualOnly, startTask, updateTask, type WriteContext } from "./api/writes.ts";
import { startPlan, startSet } from "./api/start-set.ts";
import { instructionTexts, startCheck } from "./api/reads.ts";
import { startCandidates } from "./api/candidates.ts";
import { previewQueue, setQueue } from "./managed/rpc.ts";
import { nextTask, readAutopilot, setAutopilot, startReady } from "./queue.ts";
import { resumeCheck } from "./autopilot-resume.ts";
import { taskView } from "./views.ts";
import { Dashboard } from "./dashboard.ts";
import { FakePaseo, settled } from "./runner/testing.ts";
import { ForgeCli } from "./tracker/forge.ts";
import { createStart } from "../shared/ui.ts";
import { taskSchema } from "../shared/model.ts";

/**
 * A task created as To Do only (`start: false`) is marked manual only in the plan: nothing starts it
 * on its own, on any machine, until a person starts it or lifts the mark (JOBBY-RWNJA).
 */

const PASEO = { profiles: [{ id: "p1", name: "Review", provider: "claude", model: "claude-haiku-5-5", modeId: "default" }] };
const quiet = () => new ForgeCli(async (command, args) => (command === "gh" && args[1] === "list" ? { code: 0, stdout: "[]" } : { code: 1, stdout: "" }));

type S = Awaited<ReturnType<typeof setup>>;

const world = () => setup(PASEO, { forge: quiet() });
const make = async (s: S, extra: Partial<Parameters<typeof createTask>[1]> = {}) => {
  const made = await createTask(s.ctx, { space: "TST", title: "Ship the report", project: "core", brief: "Write the weekly report.", feature: "TST-FEAT0", ...extra }, "dashboard");
  assert.equal(made.ok, true, made.error);
  return made;
};
/** The person approves the card's instructions as they are, so only the hold under test keeps a start back. */
const see = (s: S, id: string) => {
  const space = s.dashboard.spaces.get("TST")!;
  for (const part of instructionTexts(space.sync.root, space.sync.plan.entities.get(id)!)) s.dashboard.seen!.approve("TST", part);
};
const fileOf = (root: string, id: string) => join(root, "tasks", readdirSync(join(root, "tasks")).find((name) => name.startsWith(id))!);
const text = (s: S, id: string) => readFileSync(fileOf(s.sync().root, id), "utf8");
const state = (s: S, key: string) => readAutopilot(s.ctx).flags.find((f) => f.task === key || (!f.task && f.project === key));
const line = (s: S) => assert.equal(setAutopilot(s.ctx, { space: "TST", project: "core", on: true }).ok, true);
const pass = (s: S) => s.dashboard.autopilot!.passNow(s.ctx);
/** Leaves only the card under test ready in its project. */
async function alone(s: S) {
  assert.equal((await releaseTask(s.ctx, { task: "TST-RD002", to: "canceled" })).ok, true);
  for (const id of ["TST-TASK1", "TST-TASK2", "TST-FX001", "TST-DEP01"]) assert.equal((await updateTask(s.ctx, { task: id, status: "canceled" })).ok, true);
}

/** Another machine marks the card manual only, after this one chose it and before its claim reads the plan. */
function markBeforeClaim(s: S, id: string) {
  const sync = s.sync();
  const claim = sync.claim.bind(sync);
  sync.claim = (...args) => {
    sync.claim = claim;
    s.f.external("anna", (root) => {
      const path = fileOf(root, id);
      writeFileSync(path, readFileSync(path, "utf8").replace("status: todo\n", "status: todo\nmanual_only: true\n"));
    });
    return claim(...args);
  };
}

test("a task created as To Do only, seen, stays in To Do under a free project autopilot", async () => {
  const s = await world();
  try {
    await alone(s);
    const made = await make(s, { start: false });
    assert.equal(made.start, "todo_only");
    assert.match(made.start_note, /manual only/);
    assert.match(text(s, made.id), /^manual_only: true$/m);
    see(s, made.id);
    line(s);
    await pass(s);
    assert.equal(s.fake.agents.size, 0);
    assert.equal(s.task(made.id)?.status, "todo");
    assert.match(state(s, "core")?.state ?? "", /^waits: only tasks left to a person are ready: .*kept manual only/);
    assert.equal(taskView(s.dashboard, { task: made.id }).manual_only, true);
  } finally {
    s.stop();
  }
});

test("every automatic path leaves a manual-only task and says why", async () => {
  const s = await world();
  try {
    await alone(s);
    const made = await make(s, { start: false, labels: ["pilot"] });
    see(s, made.id);

    const flagged = setAutopilot(s.ctx, { space: "TST", task: made.id, on: true });
    assert.equal(flagged.ok, false);
    assert.match(flagged.error, /kept manual only.*turn Manual only off/i);

    const next = await nextTask(s.ctx, { space: "TST" });
    assert.notEqual(next.task, made.id);
    assert.match(next.passed_over + next.error, new RegExp(`${made.id}.*kept manual only`));

    const ready = await startReady(s.ctx, { feature: "TST-FEAT0", tasks: [made.id] });
    assert.deepEqual(ready.started, []);
    assert.match(ready.skipped[0]!.reason, /kept manual only/);

    const plan = await startPlan(s.ctx, { tasks: [made.id] });
    assert.deepEqual([plan.tasks[0]!.decision, plan.tasks[0]!.needs], ["needs_owner", "manual_only"]);
    const set = await startSet(s.ctx, { tasks: [made.id] });
    assert.deepEqual([set.started, set.queued], [[], []]);
    assert.match(set.not_started[0]!.reason, /kept manual only/);

    // Blocked as well: the next step names the switch, not a label the card does not carry.
    const blocked = await make(s, { title: "After it", start: false, depends_on: [made.id] });
    const held = (await startPlan(s.ctx, { tasks: [blocked.id] })).tasks[0]!;
    assert.equal(held.needs, "manual_only");
    assert.match(held.reason, /^it is kept manual only; also /);
    assert.match(held.next, /turns Manual only off.*refused now too/);
    assert.doesNotMatch(held.next, /label/);

    const candidates = await startCandidates(s.ctx, { space: "TST", limit: 50 });
    const row = candidates.tasks.find((t) => t.id === made.id)!;
    assert.deepEqual([row.group, row.reason], ["person", "it is kept manual only"]);

    const store = s.dashboard.queue!.store;
    assert.equal(store.set("TST", "core", { enabled: true, labels: ["pilot"], max_starts: 5 }, store.state().revision), undefined);
    const card = (await previewQueue(s.ctx, { space: "TST", project: "core" })).cards.find((c) => c.id === made.id)!;
    assert.deepEqual([card.action, card.reason], ["needs_owner", "it is kept manual only"]);

    // A flag paused before the mark: resuming it would only wait.
    s.dashboard.autopilot!.queue("TST", [{ task: made.id, accepted: [] }]);
    (s.dashboard.autopilot as unknown as { pause(space: string, key: string, reason: string): void }).pause("TST", `t:TST:${made.id}`, "paused: a failed start");
    const resume = resumeCheck(s.ctx, { task: made.id });
    assert.equal(resume.state, "blocked");
    assert.match(resume.error, /kept manual only/);
    s.dashboard.autopilot!.resume("TST", { task: made.id });
    await pass(s);
    assert.match(state(s, made.id)?.state ?? "", /kept manual only/);
    assert.equal(state(s, made.id)?.paused, false);
    assert.equal(s.fake.agents.size, 0);
    assert.equal(s.task(made.id)?.status, "todo");
  } finally {
    s.stop();
  }
});

test("viewing, syncing, a restart and another machine keep the mark", async () => {
  const s = await world();
  let other: Dashboard | undefined;
  try {
    await alone(s);
    const made = await make(s, { start: false });
    see(s, made.id);
    line(s);
    await s.sync().sync();
    assert.equal(s.task(made.id)?.manual_only, true);

    // Another machine, with its own data and its own project autopilot.
    const fake = new FakePaseo(PASEO);
    other = new Dashboard({ dataDir: join(s.dashboard.dataDir, "other"), fetchIntervalMs: 3_600_000, cards: { forge: quiet() }, forge: quiet() });
    other.attach(fake.api());
    await other.addSpace({ remote: s.f.remote });
    other.updateMapping([{ projectId: "prj_core", name: "core", remote: "https://github.com/acme/core", rootPath: projectCheckout() }]);
    const ctx: WriteContext = { dashboard: other, now: () => NOW, host: "anna-mbp" };
    assert.equal(markSeen(ctx, { task: made.id, hash: taskView(other, { task: made.id }).instructions_hash }).ok, true);
    setAutopilot(ctx, { space: "TST", project: "core", on: true });
    await other.autopilot!.passNow(ctx);
    assert.equal(fake.agents.size, 0);
    assert.match(readAutopilot(ctx).flags[0]!.state, /kept manual only/);

    // A restart of this one: the plan and the flags are read back.
    s.dashboard.stop();
    const restarted = new Dashboard({ dataDir: s.dashboard.dataDir, fetchIntervalMs: 3_600_000, cards: { forge: quiet() }, forge: quiet() });
    const again = new FakePaseo(PASEO);
    restarted.attach(again.api());
    await restarted.start();
    try {
      const back: WriteContext = { dashboard: restarted, now: () => NOW, host: "ergo-mbp" };
      restarted.updateMapping([{ projectId: "prj_core", name: "core", remote: "https://github.com/acme/core", rootPath: projectCheckout() }]);
      await restarted.spaces.get("TST")!.sync.sync();
      await restarted.autopilot!.passNow(back);
      assert.equal(again.agents.size, 0);
      assert.match(readAutopilot(back).flags[0]!.state, /kept manual only/);
    } finally {
      restarted.stop();
    }
  } finally {
    other?.stop();
    s.stop();
  }
});

test("a start of that one task goes past the mark and says so; the mark stays; only the switch lifts it", async () => {
  const s = await world();
  try {
    await alone(s);
    const made = await make(s, { start: false });
    see(s, made.id);
    const check = await startCheck(s.ctx, { task: made.id });
    assert.deepEqual([check.error, check.decision], ["", "needs_owner"]);
    assert.match(check.human, /^It is kept manual only: an agent starts it only because this one task was asked for$/);
    assert.match(check.issue, /^It is kept manual only/);

    const started = await startTask(s.ctx, { task: made.id });
    assert.equal(started.ok, true, started.error);
    assert.match(started.human, /kept manual only/);
    await settled(() => (s.dashboard.runs!.byTask(made.id)?.activity ?? "launching") !== "launching");
    assert.equal(s.task(made.id)?.manual_only, true);

    line(s);
    assert.equal((await releaseTask(s.ctx, { task: made.id, to: "todo" })).ok, true);
    see(s, made.id);
    await pass(s);
    assert.equal(s.task(made.id)?.status, "todo");
    assert.equal(s.fake.agents.size, 1);

    assert.deepEqual(await setManualOnly(s.ctx, { task: made.id, manual_only: false }), { ok: true, error: "" });
    await settled(() => s.task(made.id)?.status === "in_progress");
    assert.doesNotMatch(text(s, made.id), /manual_only/);
  } finally {
    s.stop();
  }
});

test("the switch puts the hold on an existing card", async () => {
  const s = await world();
  try {
    await alone(s);
    const made = await make(s, { start: false });
    assert.equal((await setManualOnly(s.ctx, { task: made.id, manual_only: false })).ok, true);
    assert.equal((await setManualOnly(s.ctx, { task: made.id, manual_only: true })).ok, true);
    assert.match(text(s, made.id), /^manual_only: true$/m);
    see(s, made.id);
    line(s);
    await pass(s);
    assert.equal(s.fake.agents.size, 0);
  } finally {
    s.stop();
  }
});

test("a mark that arrives before the claim refuses an automatic start and pauses nothing", async () => {
  for (const by of ["line", "flag", "ready", "set", "queue"] as const) {
    const s = await world();
    try {
      await alone(s);
      // Created in To Do without a start of its own, so this test's path is the only one that starts it.
      s.dashboard.autopilot!.setStartDefaults({ new_tasks: false });
      const made = await make(s, { labels: ["pilot"], acceptance: ["It works"] });
      see(s, made.id);
      markBeforeClaim(s, made.id);
      let reason = "";
      if (by === "line" || by === "flag") {
        assert.equal(setAutopilot(s.ctx, { space: "TST", ...(by === "line" ? { project: "core" } : { task: made.id }), on: true }).ok, true);
        await settled(() => s.task(made.id)?.manual_only === true);
        await pass(s);
        const flag = state(s, by === "line" ? "core" : made.id)!;
        assert.equal(flag.paused, false, `${by}: ${flag.state}`);
        reason = flag.state;
      } else if (by === "ready") {
        reason = (await startReady(s.ctx, { feature: "TST-FEAT0", tasks: [made.id] })).skipped[0]!.reason;
      } else if (by === "set") {
        reason = (await startSet(s.ctx, { tasks: [made.id] })).not_started[0]!.reason;
      } else {
        const store = s.dashboard.queue!.store;
        setQueue(s.ctx, { space: "TST", project: "core", enabled: true, labels: ["pilot"], max_starts: 5, revision: store.state().revision });
        await pass(s);
        await settled(() => s.task(made.id)?.manual_only === true);
        assert.equal(store.policy("TST", "core")?.paused ?? "", "", "the queue is not stopped");
        assert.equal(store.used("TST", "core").length, 0, "no start is counted");
        reason = "kept manual only";
      }
      assert.match(reason, /kept manual only/, by);
      assert.equal(s.task(made.id)?.manual_only, true, `${by}: the mark arrived`);
      assert.equal(s.task(made.id)?.status, "todo", by);
      assert.equal(s.fake.agents.size, 0, by);
    } finally {
      s.stop();
    }
  }
});

test("only an explicit To Do only is written: omitted and true starts, a Mac with starts off and the usage floor leave no mark", async () => {
  const s = await world();
  try {
    s.dashboard.autopilot!.setStartDefaults({ new_tasks: false });
    const omitted = await make(s);
    assert.equal(omitted.start, "todo_only");
    const asked = await make(s, { title: "Asked", start: true, depends_on: [omitted.id] });
    assert.equal(asked.start, "waits");
    for (const id of [omitted.id, asked.id, "TST-TASK1"]) assert.doesNotMatch(text(s, id), /manual_only/, id);

    (s.dashboard.paseo!.providers as unknown as { listUsage: () => Promise<unknown> }).listUsage = async () => ({
      fetchedAt: new Date().toISOString(),
      providers: [{ providerId: "claude", status: "available", windows: [{ label: "Weekly", usedPct: 60 }] }],
    });
    s.dashboard.autopilot!.setFloor(80);
    const floored = await make(s, { title: "Floored", start: true });
    assert.match(floored.start_note, /only added to To Do/);
    assert.doesNotMatch(text(s, floored.id), /manual_only/);

    // An old file stays as it was through an edit; a draft created as To Do only keeps the mark once accepted.
    assert.equal((await updateTask(s.ctx, { task: "TST-TASK1", brief: "Another brief." })).ok, true);
    assert.doesNotMatch(text(s, "TST-TASK1"), /manual_only/);
    const draft = await createTask(s.ctx, { space: "TST", title: "An idea", start: false }, "chatgpt");
    assert.equal((await updateTask(s.ctx, { task: draft.id, status: "todo", project: "core" })).ok, true);
    assert.match(draft.start_note, /marked manual only/);
    assert.equal(s.task(draft.id)?.manual_only, true);
  } finally {
    s.stop();
  }
});

test("the form sends start only for a choice it shows", () => {
  assert.equal(createStart("start", "core"), true);
  assert.equal(createStart("todo", "core"), false);
  assert.equal(createStart("", "core"), undefined);
  assert.equal(createStart("todo", ""), undefined, "no project: the choice is hidden, a draft gets no mark");
});

test("a hand-written value keeps the hold unless it plainly says off", () => {
  const read = (manual_only: unknown) => taskSchema.parse({ id: "TST-TASK1", type: "task", title: "t", status: "todo", manual_only }).manual_only;
  for (const off of [undefined, null, false, "", "false", "No", "off"]) assert.equal(read(off), undefined, String(off));
  for (const on of [true, "true", "yes", "maybe", 0, 1]) assert.equal(read(on), true, String(on));
});
