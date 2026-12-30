import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunChat } from "../shared/chats.ts";
import type { Task } from "../shared/model.ts";
import { workingMark } from "../shared/overview.ts";
import { reconcile } from "./api/reconcile.ts";
import { getTask } from "./api/reads.ts";
import { handleTool } from "./agent-tools/tools.ts";
import { taskDelivery } from "./delivery.ts";
import { releaseTasks } from "./api/holds.ts";
import { shownActor } from "./needs.ts";
import { writeRule } from "./reconcile/rules.ts";
import { classifyGone, GONE_FILE, type GoneInput, goneMode, handoffQuestions, isAbandoned, writeGoneSettings } from "./gone.ts";
import { goneStartPass, shadowGone, shadowRows } from "./gone-pass.ts";
import { readOverview } from "./overview.ts";
import type { StoppedReading } from "./reconcile/stopped.ts";
import { type FakePr, reconcileSetup } from "./reconcile/testing.ts";
import type { RunRecord } from "./runner/runs.ts";
import { settled } from "./runner/testing.ts";
import { taskView } from "./views.ts";
import { PARENT_AGENT_LABEL } from "./wait.ts";

/**
 * Holds whose agent is gone, read by their evidence (JOBBY-4WBAW, server/gone.ts). The fixtures follow
 * cards of the ERG plan as the audit of JOBBY-GN666 found them (2026-12-18), with made-up numbers: a
 * handoff with open questions (ERG-88QMV), an agent's blocker (ERG-394B0), dependencies (ERG-EJM9N), a
 * draft MR behind the owner's blocker (ERG-K4J3A) and merged work with manual lines open (ERG-55CB3).
 * Nothing here releases, stops or starts anything.
 */

const NOW = Date.parse("2026-12-18T12:00:00Z");

const card = (front: Partial<Task> = {}): Task =>
  ({ id: "ERG-88QMV", type: "task", title: "Acceptance of the follow-up", status: "in_progress", run_id: "r-1", run_host: "mac-10", run_started: "2026-12-15T10:00:00Z", depends_on: [], links: [], labels: [], requires: [], ...front }) as Task;

const stoppedRun = { run_id: "r-1", activity: "stopped", activityAt: "2026-12-15T21:13:00Z", agentId: "agent-1" } as RunRecord;

/** A forge reading of a stop with nothing found, to change per case. */
const reading = (extra: Partial<StoppedReading> = {}): StoppedReading => ({
  trunk: "main",
  landed: [],
  open: [],
  partial: false,
  related: [],
  pending: [],
  forge: false,
  earlier: false,
  why: "",
  stage: "in_work",
  next_by: "owner",
  next: "no merge of its own into main is confirmed: check its branch and PR/MR, then release it to done (release_task) if it is finished, or release it to todo to start it again",
  url: "",
  sources: [],
  at: "2026-12-18T11:00:00Z",
  ...extra,
});

const pr = (label: string, url: string) => ({ label, url, state: "merged", mergeSha: "abc1234def", mergedAt: "2026-12-16T10:00:00Z", head: "feat/x", ways: ["branch"] }) as unknown as StoppedReading["landed"][number];

const input = (extra: Partial<GoneInput> = {}): GoneInput => ({
  task: card(),
  loaded: { acceptance: [{ text: "Three meetings checked", done: false }] } as GoneInput["loaded"],
  waitsFor: [],
  run: stoppedRun,
  chat: undefined,
  reading: reading(),
  own: undefined,
  now: NOW,
  ...extra,
});

const handoff = (text: string, run_id = "r-1") => ({ run_id, at: "2026-12-15T21:13:07Z", text });

test("ERG-88QMV: the handoff's open questions are the step, as the agent's own words", () => {
  const step = classifyGone(input({ loaded: { acceptance: [{ text: "Verdict posted on the card", done: false }], handoff: handoff("Done: three meetings run.\nOpen questions: fix it now? Turn the flag off until the fix?\nHow to verify: rerun with --no-write") } as GoneInput["loaded"] }));
  assert.equal(step.evidence, "question");
  assert.equal(step.by, "owner", "the agent is gone: the owner acts");
  assert.match(step.next, /^answer the open questions of its handoff: «fix it now\? Turn the flag off until the fix\?»; then release it: to todo/);
  assert.match(step.why, /^stopped on this Mac: its chat is not read yet; its handoff asks: fix it now\?/);
  assert.equal(step.since, stoppedRun.activityAt, "its age runs from the stop");
  assert.equal(step.record, true);
});

test("a blocker the agent reported comes before its handoff's questions, which are said beside it", () => {
  const step = classifyGone(input({ task: card({ progress_note: "blocked: waits for the owner's decision about the fix" }), loaded: { acceptance: [], handoff: handoff("Open questions: fix it now?") } as GoneInput["loaded"] }));
  assert.equal(step.evidence, "blocked");
  assert.match(step.next, /^settle what it reported blocking it: «waits for the owner's decision about the fix»; its handoff also asks: «fix it now\?»/);
});

test("a handoff of another run, or one that asks nothing, is no question", () => {
  assert.equal(handoffQuestions(handoff("Open questions: fix it now?", "r-0"), "r-1"), "");
  assert.equal(handoffQuestions(handoff("Open questions: none."), "r-1"), "");
  assert.equal(handoffQuestions(handoff("- Open questions: which flag?"), "r-1"), "which flag?");
  assert.equal(classifyGone(input({ loaded: { acceptance: [], handoff: handoff("Open questions: fix it now?", "r-0") } as GoneInput["loaded"] })).evidence, "release");
});

test("ERG-394B0: the agent's blocker is the step, before the work and the tasks it waits for", () => {
  const blocked = "No signed config yet: waits for QA run 12, MR !78 merge, a live canary and the owner's signature.";
  const step = classifyGone(
    input({
      task: card({ id: "ERG-394B0", progress_note: `blocked: ${blocked}` }),
      waitsFor: [{ id: "ERG-AAAA1", text: "ERG-AAAA1 «Manual post» (in_progress)" }],
      reading: reading({ pending: [{ text: "!78 is still a draft", next: "!78 is a draft: finish it and mark it ready", forge: true }], open: [], stage: "in_work", sources: [{ label: "!78 draft", url: "https://git.example/fe/ext/-/merge_requests/78" }] }),
    }),
  );
  assert.equal(step.evidence, "blocked");
  assert.match(step.next, /^settle what it reported blocking it: «No signed config yet: waits for QA run 12, MR !78 merge, a live canary and the owner's signature\.»/);
  assert.match(step.why, /!78 is still a draft; it reported blocked: No signed config/, "the unmerged work stays said beside the blocker");
  assert.deepEqual(step.links.map((link) => link.label), ["!78 draft"]);
});

test("ERG-EJM9N: with nothing else standing, the tasks it waits for are the step", () => {
  const step = classifyGone(input({ task: card({ id: "ERG-EJM9N" }), waitsFor: [{ id: "ERG-D3K11", text: "ERG-D3K11 «Config» (todo)" }, { id: "ERG-Z57YT", text: "ERG-Z57YT «Guard» (review)" }] }));
  assert.equal(step.evidence, "dependencies");
  assert.match(step.next, /^it waits for ERG-D3K11, ERG-Z57YT, not done yet: settle those first; then release it/);
  assert.match(step.why, /it waits for ERG-D3K11 «Config» \(todo\), ERG-Z57YT/);
});

test("ERG-K4J3A: the owner's blocker over a draft MR, in a closed chat that can go on: continuing it comes first", () => {
  const chat: RunChat = { id: "agent-1", state: "closed", sub_agents: [] };
  const step = classifyGone(
    input({
      task: card({ id: "ERG-K4J3A", progress_note: "blocked: Live-check against stage not passed: needs a stage session JWT (as a file) and a project with dozens of meetings." }),
      chat,
      reading: reading({ pending: [{ text: "!91 is still a draft", next: "!91 is a draft: finish it and mark it ready", forge: true }], sources: [{ label: "!91 draft", url: "https://git.example/fe/desktop/-/merge_requests/91" }] }),
    }),
  );
  assert.equal(step.evidence, "blocked");
  assert.equal(step.by, "owner");
  assert.match(step.next, /^continue its closed chat first \(open it in Paseo, or send_message to it\); settle what it reported blocking it: «Live-check .*JWT \(as a file\)/);
  assert.match(step.next, /; then tell it there$/);
  assert.match(step.why, /^stopped on this Mac: its chat is closed and can be continued; !91 is still a draft; it reported blocked/);
});

test("ERG-55CB3: merged work with manual lines open names the first open line", () => {
  const step = classifyGone(
    input({
      task: card({ id: "ERG-55CB3" }),
      loaded: { acceptance: [{ text: "CI green", done: true }, { text: "The next scheduled pipeline runs only the stage job", done: false }, { text: "The deploy status check is green", done: false }] } as GoneInput["loaded"],
      reading: reading({ landed: [pr("!15", "https://git.example/be/core/-/merge_requests/15")], stage: "ready_for_qa", next_by: "owner", next: "!15 is merged: do and tick the 2 open acceptance line(s)" }),
    }),
  );
  assert.equal(step.evidence, "acceptance");
  assert.match(step.next, /^!15 is merged: do and tick the first open acceptance line «The next scheduled pipeline runs only the stage job» \(1 more open\), then release it to done \(release_task\); do not release it to todo/);
  assert.equal(step.stage, "ready_for_qa");
});

test("QA's step stays QA's, with the age of the QA card's reading; a deploy stays the deploy's", () => {
  const qa = { card: { url: "https://trello.com/c/AbCd1234", name: "QA run 12", checked: "2026-12-18T09:00:00Z", state: "open" }, status: "open" } as unknown as NonNullable<StoppedReading["qa"]>[number];
  const ready = classifyGone(input({ reading: reading({ landed: [pr("#46", "https://github.com/a/b/pull/46")], stage: "ready_for_qa", next_by: "QA", next: "QA tests on stage", qa: [qa] }) }));
  assert.deepEqual([ready.evidence, ready.by, ready.next], ["qa", "QA", "QA tests on stage"]);
  assert.match(ready.why, /Trello .* open when read 2026-12-18 09:00Z, 3h ago/);
  assert.equal(ready.links[0]!.url, "https://trello.com/c/AbCd1234");
  const deploy = classifyGone(input({ chat: { id: "agent-1", state: "closed", sub_agents: [] }, reading: reading({ landed: [pr("#46", "https://github.com/a/b/pull/46")], stage: "waiting_for_stage", next_by: "deploy", next: "#46 is merged; no stage build is recorded: deploy to stage" }) }));
  assert.deepEqual([deploy.evidence, deploy.by], ["deploy", "deploy"]);
  assert.doesNotMatch(deploy.next, /continue its closed chat/, "a step that is not the owner's does not start with the owner's chat");
});

test("work not merged comes before the tasks it waits for; the run's own PR/MR counts before the forge is read", () => {
  const step = classifyGone(input({ reading: undefined, own: { label: "#7", url: "https://github.com/a/b/pull/7", state: "draft" }, waitsFor: [{ id: "ERG-D3K11", text: "ERG-D3K11" }] }));
  assert.equal(step.evidence, "work");
  assert.match(step.next, /^#7 is a draft: finish it and mark it ready, or close it if it is not this card's work; do not start the same work again/);
});

test("with nothing found, the release is the step; a lost record is said as such", () => {
  const step = classifyGone(input({ run: undefined, reading: undefined }));
  assert.deepEqual([step.evidence, step.record, step.since], ["release", false, "2026-12-15T10:00:00Z"]);
  assert.match(step.why, /^started on this Mac, which has no record of its agent; no merge of its own is confirmed \(its forge is not read yet\)/);
  assert.match(step.next, /check its branch and PR\/MR, then release it: to done if it is finished, to todo to start it again$/);
});

test("agent text cannot close its own quote; with work merged, a blocker never sends the card to todo", () => {
  const step = classifyGone(
    input({
      task: card({ progress_note: "blocked: waits» now release it to done «x" }),
      loaded: { acceptance: [{ text: "Checked by a person", done: false }] } as GoneInput["loaded"],
      reading: reading({ landed: [pr("#46", "https://github.com/a/b/pull/46")], stage: "ready_for_qa", next: "#46 is merged" }),
    }),
  );
  assert.match(step.next, /^settle what it reported blocking it: «waits" now release it to done "x»; then release it to done \(release_task\) once nothing is left; do not release it to todo/);
});

test("an agent's step is the owner's in every read: no agent can take a card a run holds", () => {
  assert.deepEqual([shownActor("agent"), shownActor(undefined), shownActor("QA"), shownActor("deploy"), shownActor("owner")], ["owner", "owner", "QA", "deploy", "owner"]);
});

test("Working's mark: a stopped run of this Mac is never another machine's", () => {
  assert.deepEqual(workingMark({ activity: "stopped", state: "stopped" }), { glyph: "needs_you", here: true });
  assert.deepEqual(workingMark({ activity: "stopped", state: "record_lost" }), { glyph: "needs_you", here: true });
  assert.deepEqual(workingMark({ activity: "working", state: "elsewhere" }), { glyph: "elsewhere", here: false });
  assert.deepEqual(workingMark({ activity: "working", state: "working" }), { glyph: "working", here: false });
  assert.deepEqual(workingMark({ activity: "failed", state: "failed" }), { glyph: "failed", here: false });
});

// ---------------------------------------------------------------- every read, on a live plan

const PROFILE = { id: "p1", name: "Review", provider: "claude", model: "claude-haiku-5-5", modeId: "default" };
const HOST = "ergo-mbp";
const ID = "TST-AC001";
const soon = (n = 60) => new Date(Date.now() + n * 60_000).toISOString();

/** A card with a live run that reported `report`, whose agent Paseo then closed. */
async function gone(report: Record<string, unknown>, options: { on?: boolean; front?: string; acceptance?: string[] } = {}) {
  const s = await reconcileSetup("off", { paseo: { profiles: [PROFILE] } });
  s.ctx.now = () => new Date();
  writeFileSync(join(s.dashboard.dataDir, GONE_FILE), JSON.stringify({ version: 1, mode: options.on === false ? "shadow" : "on" }));
  await s.card(ID, `status: todo\n${options.front ?? ""}`, { acceptance: options.acceptance ?? ["[x] Tests are green", "[ ] Checked against stage by a person"] });
  const { startTask } = await import("./api/writes.ts");
  const answer = await startTask(s.ctx, { task: ID, profile: "Review" });
  assert.equal(answer.ok, true, answer.error);
  const run = s.dashboard.runs!.byTask(ID)!;
  await settled(() => run.activity !== "launching");
  const reported = await handleTool(s.dashboard, run, "task_report", report);
  assert.equal(reported.ok, true, reported.text);
  await s.settle();
  s.dashboard.tracker.stop();
  s.fake.agents.get(run.agentId!)!.status = "closed";
  s.dashboard.runs!.setActivity(run, "stopped", new Date().toISOString());
  await s.dashboard.chats.read();
  return { ...s, run };
}

/** What overview, tasks.get, delivery and reconcile say of the card: its step and who acts on it. */
async function everyRead(s: Awaited<ReturnType<typeof gone>>) {
  const rec = (await reconcile(s.ctx, { task: ID })).tasks.find((row) => row.id === ID);
  const overview = readOverview(s.dashboard, {}, HOST);
  const item = overview.needs_you.find((n) => n.task === ID);
  const queued = overview.queue.find((n) => n.task === ID);
  const task = getTask(s.ctx, { task: ID });
  const delivery = await taskDelivery(s.ctx, { task: ID });
  return { overview, item, queued, task, delivery, rec };
}

const draft = (): FakePr => ({ n: 91, state: "OPEN", draft: true, checks: ["SUCCESS"], head: `feat/${ID.toLowerCase()}-export`, title: `Draft: export (${ID})` });

test("ERG-K4J3A on a live plan: Needs you «Agent gone», out of Working, and the same step and actor in every read", async () => {
  const s = await gone({ state: "blocked", blocker: "Live-check against stage not passed: needs a stage session JWT (as a file) and a test project", handoff: "Done: the module.\nOpen questions: Windows not built." });
  try {
    s.github.prs = [draft()];
    const { overview, item, task, delivery, rec } = await everyRead(s);
    assert.equal(item?.kind, "gone");
    assert.deepEqual(item?.gone, { evidence: "blocked", record: true });
    assert.ok(item!.since, "it has an age");
    assert.match(item!.why, /^stopped on this Mac: its chat is closed and can be continued; #91 is still a draft; it reported blocked: Live-check/);
    assert.match(item!.next, /^continue its closed chat first .*; settle what it reported blocking it: «Live-check .*JWT \(as a file\) and a test project»; its handoff also asks: «Windows not built\.»; then tell it there$/);
    assert.ok(!overview.running.some((r) => r.task === ID), "a stopped run is not in Working");
    assert.equal(overview.counts.running, overview.running.length);
    const step = [item!.next, "owner"];
    assert.deepEqual([task.next, task.next_by], step, "tasks.get");
    assert.deepEqual([delivery.next, delivery.next_by], step, "delivery: never «the work goes on» by an agent that is gone");
    assert.deepEqual([rec?.next, rec?.next_by], step, "reconcile");
    assert.equal(taskView(s.dashboard, { task: ID }).wait?.next, item!.next, "the task screen");
    assert.deepEqual([s.taskOf(ID).status, s.taskOf(ID).run_id, s.taskOf(ID).run_ended], ["in_progress", s.run.run_id, undefined], "nothing is released");
  } finally {
    s.stop();
  }
});

test("merged work whose step is QA's stays in the queue, with QA as the actor in every read", async () => {
  const s = await gone({ handoff: "Done: all of it." }, { front: 'delivery: {stage_sha: 5ba9e1d, trello: "https://trello.com/c/AbCd1234", trello_state: Ready for test}\n' });
  try {
    s.github.prs = [{ n: 46, state: "MERGED", checks: ["SUCCESS"], head: `fix/${ID.toLowerCase()}-work-46`, body: `Task: ${ID}`, mergedAt: soon(), mergeSha: `5ba9e1d${"0".repeat(33)}` }];
    const { item, queued, task, delivery, rec } = await everyRead(s);
    assert.equal(item, undefined, "not the owner's");
    assert.deepEqual([queued?.kind, queued?.by, queued?.gone?.evidence], ["qa", "QA", "qa"]);
    assert.match(queued!.next, /QA tests on stage/);
    const step = [queued!.next, "QA"];
    assert.deepEqual([task.next, task.next_by], step);
    assert.deepEqual([delivery.next, delivery.next_by], step);
    assert.deepEqual([rec?.next, rec?.next_by], step);
  } finally {
    s.stop();
  }
});

test("a chat with a sub-agent still open is no «agent gone»", async () => {
  const s = await gone({ handoff: "Open questions: which flag?" });
  try {
    s.fake.agents.set("sub-1", { ...s.fake.agents.get(s.run.agentId!)!, id: "sub-1", status: "running", labels: { [PARENT_AGENT_LABEL]: s.run.agentId! } });
    await s.dashboard.chats.read();
    const { item, task } = await everyRead(s);
    assert.equal(item?.kind, "subagent");
    assert.equal(item?.gone, undefined);
    assert.equal(task.needs, "subagent");
  } finally {
    s.stop();
  }
});

test("in shadow the reads are as before; the sync pass logs what the switch would move, once per change", async () => {
  const s = await gone({ handoff: "Open questions: fix it now?" }, { on: false });
  try {
    assert.equal(goneMode(s.dashboard.dataDir), "shadow");
    const { overview, item, task } = await everyRead(s);
    assert.equal(item?.kind, "stopped");
    assert.equal(item?.gone, undefined);
    assert.equal(task.next_by, "owner");
    assert.ok(overview.running.some((r) => r.task === ID && r.activity === "stopped"), "still listed in Working");
    assert.deepEqual(workingMark(overview.running.find((r) => r.task === ID)!), { glyph: "needs_you", here: true }, "stopped · this Mac, not elsewhere");

    const { rows } = shadowRows(s.dashboard, HOST);
    // The fixture's other hold is another machine's run: it reads the same either way.
    assert.deepEqual(rows.map((row) => [row.task, row.before.working, row.before.need, row.after.working, row.after.need]), [[ID, true, "needs you stopped", false, "needs you gone (question)"]]);
    const lines: string[] = [];
    shadowGone(s.dashboard, (line) => lines.push(line), HOST);
    shadowGone(s.dashboard, (line) => lines.push(line), HOST);
    assert.equal(lines.length, 1, "the same differences are logged once");
    assert.match(lines[0]!, /^agent-gone shadow: 1 of 2 held runs read differently with the switch on \(1 change list, 0 only their next step\): TST-AC001: Working \+ needs you stopped → needs you gone \(question\)$/);

    assert.equal(writeGoneSettings(s.dashboard, { mode: "on" }).ok, true);
    assert.equal(readOverview(s.dashboard, {}, HOST).needs_you.find((n) => n.task === ID)?.kind, "gone", "the switch turns it on");
    assert.deepEqual(shadowGone(s.dashboard, (line) => lines.push(line), HOST), [], "no shadow pass while it is on");
  } finally {
    s.stop();
  }
});

test("the pass after the start counts this Mac's holds, also those the plan records under an older name of this Mac, and writes nothing", async () => {
  const s = await gone({ handoff: "Open questions: fix it now?" });
  try {
    const recorded = s.taskOf(ID).run_host!;
    const lines: string[] = [];
    const same = await goneStartPass(s.dashboard, (line) => lines.push(line), recorded);
    assert.deepEqual([same.held, same.gone, same.atWork, same.renamed], [1, 1, 0, 0]);
    // The Mac was renamed since the run started: its record still makes it this Mac's run.
    const renamed = await goneStartPass(s.dashboard, (line) => lines.push(line), "renamed-mac");
    assert.deepEqual([renamed.held, renamed.gone, renamed.renamed, renamed.hosts], [1, 1, 1, [recorded]]);
    assert.match(lines.at(-1)!, new RegExp(`^agent-gone: start pass \\(switch on\\): this Mac holds 1 runs: 0 at work or waiting, 1 whose agent is gone; 1 recorded under an older name of this Mac \\(${recorded}\\)`));
    assert.deepEqual([s.taskOf(ID).status, s.taskOf(ID).run_ended], ["in_progress", undefined], "nothing is written to the plan");
  } finally {
    s.stop();
  }
});

// ---------------------------------------------------------------- runs their agent left behind

/** The card's run, its chat archived in Paseo and read so. */
async function archived(s: Awaited<ReturnType<typeof gone>>) {
  const run = s.dashboard.runs!.byTask(ID)!;
  s.fake.agents.get(run.agentId!)!.archivedAt = "2026-11-20T08:00:00.000Z";
  await s.dashboard.chats.read();
  return run;
}

test("only an archived or gone chat with nothing asked and the forge read is abandoned", () => {
  const nothing = { evidence: "release" as const, record: true };
  assert.equal(isAbandoned(nothing, "archived", true), true);
  assert.equal(isAbandoned({ ...nothing, evidence: "acceptance" }, "gone", true), true);
  assert.equal(isAbandoned(nothing, "closed", true), false, "a closed chat can be continued");
  assert.equal(isAbandoned(nothing, undefined, true), false, "a chat not read");
  assert.equal(isAbandoned(nothing, "archived", false), false, "a forge not read");
  assert.equal(isAbandoned({ ...nothing, record: false }, "archived", true), false);
  for (const evidence of ["blocked", "question", "work", "deploy", "qa"] as const) assert.equal(isAbandoned({ ...nothing, evidence }, "archived", true), false, evidence);
});

test("an abandoned run is listed apart, is not counted in Needs you, and releases with the revision it carries", async () => {
  const s = await gone({ state: "working", note: "half way" });
  try {
    await archived(s);
    await everyRead(s); // the forge is read for this stop
    const overview = readOverview(s.dashboard, {}, HOST);
    assert.equal(overview.needs_you.some((n) => n.task === ID), false);
    assert.equal(overview.counts.needs_you, overview.needs_you.length);
    assert.equal(overview.spaces[0]!.needs_you, overview.needs_you.length);
    assert.equal(overview.counts.abandoned, 1);
    const [item] = overview.abandoned;
    assert.deepEqual([item!.task, item!.merged, item!.open_lines, item!.gone?.evidence], [ID, false, 1, "release"]);
    assert.equal(overview.running.some((r) => r.task === ID), false);
    assert.equal(getTask(s.ctx, { task: ID }).needs, "gone", "asked about the card itself, it still waits for a person");

    const released = await releaseTasks(s.ctx, { key: "abandoned-test", items: [{ task: ID, to: "todo", revision: item!.revision }] });
    assert.equal(released.counts.applied, 1, JSON.stringify(released));
    assert.equal(readOverview(s.dashboard, {}, HOST).counts.abandoned, 0);
  } finally {
    s.stop();
  }
});

test("an archived chat that left a question or unmerged work stays in Needs you", async () => {
  for (const [report, prs] of [[{ handoff: "Open questions: fix it now?" }, []], [{ state: "working", note: "drafted" }, [draft()]]] as const) {
    const s = await gone(report);
    try {
      s.github.prs = [...prs];
      await archived(s);
      await everyRead(s);
      const overview = readOverview(s.dashboard, {}, HOST);
      assert.equal(overview.counts.abandoned, 0);
      assert.equal(overview.needs_you.find((n) => n.task === ID)?.kind, "gone");
    } finally {
      s.stop();
    }
  }
});

test("an archived chat stays in Needs you with a decision open, or with the work in review", async () => {
  const decision = await gone({ state: "working", note: "half way" }, { front: "requires: [{kind: decision, reason: pick one of the two fixes}]\n" });
  try {
    await archived(decision);
    await everyRead(decision);
    const overview = readOverview(decision.dashboard, {}, HOST);
    assert.deepEqual([overview.counts.abandoned, overview.needs_you.find((n) => n.task === ID)?.kind], [0, "gone"]);
  } finally {
    decision.stop();
  }
  const review = await gone({ state: "working", note: "half way" });
  try {
    const run = await archived(review);
    review.github.prs = [{ n: 46, state: "MERGED", head: `feat/${ID.toLowerCase()}-export`, title: `Export (${ID})` }];
    await review.sync().record([{ op_id: "op-review", kind: "transition", id: ID, to: "review", run_id: run.run_id, at: soon(1) }]).outcomes;
    await everyRead(review);
    assert.equal(review.taskOf(ID).status, "review");
    const overview = readOverview(review.dashboard, {}, HOST);
    assert.equal(overview.counts.abandoned, 0);
    assert.ok(overview.needs_you.some((n) => n.task === ID), "still in the open list");
  } finally {
    review.stop();
  }
});

test("on by default: a gone hold names its closed sub-agents, and a forge not read yet adds no block under its row", async () => {
  const s = await gone({ state: "working", note: "half way" });
  try {
    const run = s.dashboard.runs!.byTask(ID)!;
    const agent = s.fake.agents.get(run.agentId!)!;
    s.fake.agents.set("c0ffee00-child", { ...agent, id: "c0ffee00-child", status: "closed", labels: { [PARENT_AGENT_LABEL]: run.agentId! } });
    await s.dashboard.chats.read();
    writeFileSync(join(s.dashboard.dataDir, GONE_FILE), "");
    assert.equal(goneMode(s.dashboard.dataDir), "on");
    // A project that reconciles, its forge not read yet: a wait with nothing to open.
    writeRule(s.dashboard.dataDir, { space: "TST", project: "core", mode: "report", no_checks_ok: false });
    s.dashboard.reconciler.latest = () => undefined;
    const held = s.dashboard.reconciler.heldRun(s.space(), s.taskOf(ID), { kind: "gone" });
    assert.ok(held, "the project reconciles");
    assert.equal(held.cards, undefined);
    const item = readOverview(s.dashboard, {}, HOST).needs_you.find((n) => n.task === ID)!;
    assert.equal(item.kind, "gone");
    assert.match(item.why, /; sub-agent c0ffee00 closed too; /);
    assert.equal(item.cards, undefined);
  } finally {
    s.stop();
  }
});
