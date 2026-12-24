import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setup } from "./api/testing.ts";
import { createTask, markSeen, releaseTask, setManualOnly, startTask, updateTask } from "./api/writes.ts";
import { startPlan, startSet } from "./api/start-set.ts";
import { instructionTexts, startCheck } from "./api/reads.ts";
import { startCandidates } from "./api/candidates.ts";
import { previewQueue, setQueue } from "./managed/rpc.ts";
import { nextTask, readAutopilot, setAutopilot, startReady } from "./queue.ts";
import { resumeCheck } from "./autopilot-resume.ts";
import { featureView, taskView } from "./views.ts";
import { settled } from "./runner/testing.ts";
import { ForgeCli } from "./tracker/forge.ts";

/**
 * A brief that lists an open question waits for the person's answer on every automatic start; a start of
 * that one task still goes and shows the question (JOBBY-WK4AC).
 */

const PASEO = { profiles: [{ id: "p1", name: "Review", provider: "claude", model: "claude-haiku-5-5", modeId: "default" }] };
const quiet = () => new ForgeCli(async (command, args) => (command === "gh" && args[1] === "list" ? { code: 0, stdout: "[]" } : { code: 1, stdout: "" }));

const PLAIN = "Write the weekly report.";
const ASKING = `${PLAIN}\n\n## Open questions\n- Bars or lines?`;
const HELD = /its brief has an open question \(Bars or lines\?\)/;

type S = Awaited<ReturnType<typeof setup>>;

const world = () => setup(PASEO, { forge: quiet() });
const make = async (s: S, extra: Partial<Parameters<typeof createTask>[1]> = {}) => {
  const made = await createTask(s.ctx, { space: "TST", title: "Ship the report", project: "core", brief: ASKING, feature: "TST-FEAT0", ...extra }, "dashboard");
  assert.equal(made.ok, true, made.error);
  return made;
};
/** The person approves the card's instructions as they are, so only the hold under test keeps a start back. */
const see = (s: S, id: string) => {
  const space = s.dashboard.spaces.get("TST")!;
  for (const part of instructionTexts(space.sync.root, space.sync.plan.entities.get(id)!)) s.dashboard.seen!.approve("TST", part);
};
const rewrite = async (s: S, id: string, brief: string) => {
  const answer = await updateTask(s.ctx, { task: id, brief });
  assert.equal(answer.ok, true, answer.error);
  see(s, id);
};
const state = (s: S, key: string) => readAutopilot(s.ctx).flags.find((f) => f.task === key || (!f.task && f.project === key));
const line = (s: S) => assert.equal(setAutopilot(s.ctx, { space: "TST", project: "core", on: true }).ok, true);
const pass = (s: S) => s.dashboard.autopilot!.passNow(s.ctx);
const launched = (s: S, id: string) => settled(() => (s.dashboard.runs!.byTask(id)?.activity ?? "launching") !== "launching");
/** Leaves only the card under test ready in its project. */
async function alone(s: S) {
  assert.equal((await releaseTask(s.ctx, { task: "TST-RD002", to: "canceled" })).ok, true);
  for (const id of ["TST-TASK1", "TST-TASK2", "TST-FX001", "TST-DEP01"]) assert.equal((await updateTask(s.ctx, { task: id, status: "canceled" })).ok, true);
}
const enableQueue = (s: S) => {
  const store = s.dashboard.queue!.store;
  assert.equal(store.set("TST", "core", { enabled: true, labels: ["pilot"], max_starts: 5 }, store.state().revision), undefined);
};

/** Another machine adds a question, after this one chose the card and before its claim reads the plan. */
function askBeforeClaim(s: S, id: string) {
  const sync = s.sync();
  const claim = sync.claim.bind(sync);
  let reached = false;
  sync.claim = (...args) => {
    sync.claim = claim;
    reached = true;
    s.f.external("anna", (root) => {
      const path = join(root, "tasks", readdirSync(join(root, "tasks")).find((name) => name.startsWith(id))!);
      writeFileSync(path, readFileSync(path, "utf8").replace(PLAIN, ASKING.replace("## Open", "### Open")));
    });
    return claim(...args);
  };
  return () => reached;
}

test("a seen card with an open question stays in To Do under a free project autopilot, until it is answered", async () => {
  const s = await world();
  try {
    await alone(s);
    line(s);
    const made = await make(s);
    assert.equal(made.start, "waits");
    assert.match(made.start_note, /open question \(Bars or lines\?\)\. Answer it/);
    see(s, made.id);
    await pass(s);
    assert.equal(s.fake.agents.size, 0);
    assert.equal(s.task(made.id)?.status, "todo");
    assert.match(state(s, "core")?.state ?? "", /^waits: only tasks left to a person are ready: .*open question \(Bars or lines\?\)/);
    assert.match(taskView(s.dashboard, { task: made.id }).hold, HELD);

    await rewrite(s, made.id, `${PLAIN}\n\n## Open questions\n- [x] Bars or lines? Bars.`);
    await pass(s);
    await settled(() => s.task(made.id)?.status === "in_progress");
  } finally {
    s.stop();
  }
});

test("every automatic path holds the same unanswered card and says why", async () => {
  const s = await world();
  try {
    await alone(s);
    const made = await make(s, { labels: ["pilot"] });
    see(s, made.id);

    const flagged = setAutopilot(s.ctx, { space: "TST", task: made.id, on: true });
    assert.equal(flagged.ok, false);
    assert.match(flagged.error, /open question \(Bars or lines\?\).*answer the question/i);

    const next = await nextTask(s.ctx, { space: "TST" });
    assert.notEqual(next.task, made.id);
    assert.match(next.passed_over + next.error, HELD);

    assert.match(featureView(s.dashboard, { feature: "TST-FEAT0" }).phases.flat().find((t) => t.id === made.id)!.human, HELD);
    const ready = await startReady(s.ctx, { feature: "TST-FEAT0", tasks: [made.id] });
    assert.deepEqual(ready.started, []);
    assert.match(ready.skipped[0]!.reason, HELD);

    // A dependent start: what waits for the held card is not queued behind it.
    const after = await make(s, { title: "After it", brief: PLAIN, depends_on: [made.id] });
    see(s, after.id);
    const plan = await startPlan(s.ctx, { tasks: [made.id, after.id] });
    const first = plan.tasks.find((t) => t.id === made.id)!;
    assert.deepEqual([first.decision, first.needs], ["needs_owner", "open_question"]);
    assert.match(first.next, /answers it in the brief.*start_task/);
    assert.equal(plan.tasks.find((t) => t.id === after.id)!.decision, "blocked");
    const set = await startSet(s.ctx, { tasks: [made.id, after.id] });
    assert.deepEqual([set.started, set.queued], [[], []]);
    assert.match(set.not_started.find((t) => t.id === made.id)!.reason, HELD);

    const candidates = await startCandidates(s.ctx, { space: "TST", limit: 50 });
    const row = candidates.tasks.find((t) => t.id === made.id)!;
    assert.deepEqual([row.group, row.reason], ["decision", "an open question in its brief: Bars or lines?"]);

    enableQueue(s);
    const card = (await previewQueue(s.ctx, { space: "TST", project: "core" })).cards.find((c) => c.id === made.id)!;
    assert.deepEqual([card.action, card.needs], ["needs_owner", "question"]);

    s.dashboard.autopilot!.queue("TST", [{ task: made.id, accepted: [] }]);
    (s.dashboard.autopilot as unknown as { pause(space: string, key: string, reason: string): void }).pause("TST", `t:TST:${made.id}`, "paused: a failed start");
    const resume = resumeCheck(s.ctx, { task: made.id });
    assert.equal(resume.state, "blocked");
    assert.match(resume.error, HELD);
    s.dashboard.autopilot!.resume("TST", { task: made.id });
    await pass(s);
    assert.match(state(s, made.id)?.state ?? "", HELD);
    assert.equal(s.fake.agents.size, 0);
    assert.equal(s.task(made.id)?.status, "todo");
  } finally {
    s.stop();
  }
});

test("a dependent already queued is held when a question was added while it waited", async () => {
  const s = await world();
  try {
    await alone(s);
    const first = await make(s, { brief: PLAIN, start: false });
    const after = await make(s, { title: "After it", brief: PLAIN, depends_on: [first.id] });
    see(s, first.id);
    see(s, after.id);
    s.dashboard.autopilot!.queue("TST", [{ task: after.id, accepted: [] }]);
    await rewrite(s, after.id, ASKING);
    assert.equal((await updateTask(s.ctx, { task: first.id, status: "done" })).ok, true);
    await pass(s);
    assert.equal(s.fake.agents.size, 0);
    assert.match(state(s, after.id)?.state ?? "", HELD);
    assert.equal(state(s, after.id)?.paused, false);
  } finally {
    s.stop();
  }
});

test("headings in English and Ukrainian hold the start; answered, empty and prose ones do not", async () => {
  const s = await world();
  try {
    await alone(s);
    const made = await make(s, { brief: PLAIN, start: false });
    const hold = async (brief: string) => {
      await rewrite(s, made.id, `${PLAIN}\n\n${brief}`);
      return (await startPlan(s.ctx, { tasks: [made.id] })).tasks[0]!.needs;
    };
    for (const brief of ["## Open questions\n- Bars or lines?", "**Open questions:** bars or lines?", "## Відкриті питання\n- Стовпці чи лінії?", "Відкриті питання:\n- [ ] Який регіон?"]) {
      assert.equal(await hold(brief), "open_question", brief);
    }
    // Manual only from the create is what is left once no question holds the card.
    for (const brief of [
      "## Open questions\n- [x] Bars or lines? Bars.",
      "## Відкриті питання\n\n- [x] Який регіон? EU.",
      "## Open questions\n\n## Notes\nnone yet",
      "## Відкриті питання\nнемає",
      "Answer the open questions in the FAQ.",
      "Закрий відкриті питання з минулого тижня.",
    ]) {
      assert.equal(await hold(brief), "manual_only", brief);
    }
  } finally {
    s.stop();
  }
});

test("a question added after the preview is seen by the start that follows it", async () => {
  const s = await world();
  try {
    await alone(s);
    const fresh = await make(s, { brief: PLAIN, start: false });
    assert.equal((await setManualOnly(s.ctx, { task: fresh.id, manual_only: false })).ok, true);
    see(s, fresh.id);
    assert.equal((await startPlan(s.ctx, { tasks: [fresh.id] })).tasks[0]!.decision, "can_start");
    await rewrite(s, fresh.id, ASKING);
    const set = await startSet(s.ctx, { tasks: [fresh.id] });
    assert.deepEqual([set.started, set.queued], [[], []]);
    assert.match(set.not_started[0]!.reason, HELD);
    assert.equal(s.fake.agents.size, 0);
  } finally {
    s.stop();
  }
});

test("a question that arrives before the claim refuses an automatic start and pauses nothing", async () => {
  for (const by of ["line", "flag", "ready", "set", "queue"] as const) {
    const s = await world();
    try {
      await alone(s);
      const made = await make(s, { brief: PLAIN, labels: ["pilot"], start: false });
      if (by === "queue") enableQueue(s);
      const reached = askBeforeClaim(s, made.id);
      // Lifting the mark runs a pass of its own, so the flags are set first.
      if (by === "line") line(s);
      if (by === "flag") s.dashboard.autopilot!.queue("TST", [{ task: made.id, accepted: [] }]);
      assert.equal((await setManualOnly(s.ctx, { task: made.id, manual_only: false })).ok, true);
      see(s, made.id);
      if (by === "line" || by === "flag" || by === "queue") await pass(s);
      if (by === "ready") assert.match((await startReady(s.ctx, { feature: "TST-FEAT0", tasks: [made.id] })).skipped[0]!.reason, HELD, by);
      if (by === "set") assert.match((await startSet(s.ctx, { tasks: [made.id] })).not_started[0]!.reason, HELD, by);
      await settled(reached);
      assert.equal(s.fake.agents.size, 0, by);
      assert.equal(s.task(made.id)?.status, "todo", by);
      assert.deepEqual(readAutopilot(s.ctx).flags.filter((f) => f.paused), [], by);
      if (by === "queue") assert.equal(s.dashboard.queue!.store.active()[0]?.paused ?? "", "", by);
    } finally {
      s.stop();
    }
  }
});

test("a long question and another hold are both read back, and resume keeps its next step", async () => {
  const s = await world();
  try {
    await alone(s);
    const long = `Should the weekly report ${"compare every region against the plan ".repeat(5)}or not?`;
    const made = await make(s, { brief: `${PLAIN}\n\n## Open questions\n- ${long}`, start: false });
    assert.equal((await updateTask(s.ctx, { task: made.id, requires: [{ kind: "owner", reason: "pick the grace period" }] })).ok, true);
    see(s, made.id);
    const { human } = await startCheck(s.ctx, { task: made.id });
    assert.match(human, /^Its brief has an open question \(Should the weekly report .*…\); also it waits for owner: pick the grace period/);

    s.dashboard.autopilot!.queue("TST", [{ task: made.id, accepted: [] }]);
    (s.dashboard.autopilot as unknown as { pause(space: string, key: string, reason: string): void }).pause("TST", `t:TST:${made.id}`, "paused: a failed start");
    const resume = resumeCheck(s.ctx, { task: made.id });
    assert.equal(resume.state, "blocked");
    assert.match(resume.error.slice(0, 270), /Next: the user answers it in the brief, or start_task if they ask for this one task\./);
  } finally {
    s.stop();
  }
});

test("a start of that one task goes past the question and shows it, beside a person's label too", async () => {
  const s = await world();
  try {
    await alone(s);
    const made = await make(s);
    see(s, made.id);
    const check = await startCheck(s.ctx, { task: made.id });
    assert.deepEqual([check.error, check.decision], ["", "needs_owner"]);
    assert.match(check.human, /^Its brief has an open question \(Bars or lines\?\): an agent starts it only because/);
    assert.match(check.issue, /^Its brief has an open question \(Bars or lines\?\)/);

    // A label of a person's work keeps its own say on every automatic path; a direct start shows both.
    s.f.external("ergo", (root) => {
      const path = join(root, "space.yaml");
      writeFileSync(path, `${readFileSync(path, "utf8").replace(/^defaults:.*\n(?:[ \t]+.*\n)*/m, "")}defaults:\n  human_labels: [manual]\n`);
    });
    await s.sync().sync();
    const marked = await make(s, { title: "Marked too", labels: ["manual"] });
    see(s, marked.id);
    assert.match(taskView(s.dashboard, { task: marked.id }).hold, /^label manual marks it as a person's work$/);
    const both = await startCheck(s.ctx, { task: marked.id });
    assert.match(both.human, /^Its brief has an open question \(Bars or lines\?\); also label manual marks it/);

    const started = await startTask(s.ctx, { task: made.id });
    assert.equal(started.ok, true, started.error);
    assert.match(started.human, /^Its brief has an open question \(Bars or lines\?\)/);
    await launched(s, made.id);
  } finally {
    s.stop();
  }
});
