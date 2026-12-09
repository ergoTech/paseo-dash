import { test } from "node:test";
import assert from "node:assert/strict";
import { said, setup } from "./api/testing.ts";
import { updateTask } from "./api/writes.ts";
import { taskDelivery } from "./delivery.ts";
import { readOverview } from "./overview.ts";
import type { QaCard } from "../shared/model.ts";
import { lostStatement, type QaReading } from "./qa-cards.ts";

/**
 * QA reconciliation by scenario (JOBBY-CQ93H), with made-up cards in the shapes met: a done task that
 * left every list once proofs were recorded, though one report held a failed step with an open retest,
 * and an accepted report with no result for the block a task needs. Nothing here moves a task's status.
 */

const url = (n: string) => `https://trello.com/c/Card${n}`;
const T1 = "2026-10-20T09:00:00.000Z";
const T2 = "2026-10-22T09:00:00.000Z";
const T3 = "2026-10-23T09:00:00.000Z";
const T4 = "2026-10-24T09:00:00.000Z";
const ID = "TST-FX001";

type Setup = Awaited<ReturnType<typeof setup>>;
const read = (n: string, checked: string, extra: Partial<QaReading> = {}): QaReading => ({ url: url(n), checked, state: "open", name: `#${n} · QA`, list: "Accepted", ...extra });
const record = async (s: Setup, readings: QaReading[]) => {
  const written = await updateTask(s.ctx, { task: ID, delivery: { trello_cards: readings } });
  assert.equal(written.ok, true, written.error);
  return written;
};
/** Where the overview says the card: each of its items as [list, kind]. */
const where = (s: Setup) => {
  const overview = readOverview(s.dashboard, { limit: 200 });
  return [...overview.needs_you.map((n) => ["owner", n] as const), ...overview.queue.map((n) => [n.by, n] as const)].filter(([, n]) => n.task === ID).map(([by, n]) => [by, n.kind]);
};
const item = (s: Setup) => said(readOverview(s.dashboard, { limit: 200 })).find((n) => n.task === ID)!;
const statuses = async (s: Setup) => (await taskDelivery(s.ctx, { task: ID })).qa_cards!.map((c) => [c.label, c.status]);

async function done(qa?: "passed") {
  const s = await setup();
  const written = await updateTask(s.ctx, { task: ID, status: "done", delivery: { trello: url("101"), ...(qa ? { qa } : {}) } });
  assert.equal(written.ok, true, written.error);
  await updateTask(s.ctx, { task: ID, delivery: { trello: url("102") } });
  return s;
}

test("a proof does not settle a report with a failed step: its retest keeps the card in QA's queue", async () => {
  const s = await done("passed");
  try {
    await updateTask(s.ctx, { task: ID, delivery: { trello: url("101") } });
    await record(s, [read("101", T1, { proof: "report accepted, comment on #101" })]);
    await updateTask(s.ctx, { task: ID, delivery: { trello: url("102") } });
    await record(s, [read("102", T1, { proof: "session accepted, comment on #102" })]);
    assert.deepEqual(where(s), [], "proofs alone settle it, as before");

    // The report read step by step: one step failed and nothing runs it again yet.
    await record(s, [read("101", T2, { report: "accepted", scenarios: [{ name: "step 7: section titles", result: "failed", note: "shown in English" }] })]);
    assert.deepEqual(where(s), [["owner", "qa"]], "a failed step is the owner's decision");
    assert.match(item(s).why, /#101 step 7: section titles failed \(shown in English\)/);

    // The retest is named: the failed step is carried there, and QA is who it waits for.
    await record(s, [
      read("101", T3, { scenarios: [{ name: "step 7: section titles", result: "failed", retest: url("103") }] }),
      read("103", T3, { list: "Ready to test", tester: "Anna" }),
    ]);
    assert.deepEqual(await statuses(s), [["#101", "retest"], ["#102", "proven"], ["#103", "open"]]);
    assert.deepEqual(where(s), [["QA", "qa"]]);
    const overview = readOverview(s.dashboard, {});
    assert.deepEqual([overview.counts.needs_you, overview.counts.qa, overview.queue[0]!.who], [0, 1, "Anna"]);
    assert.equal((await taskDelivery(s.ctx, { task: ID })).next_by, "QA");

    // Reading the same cards again adds no card, no scenario and no item.
    const before = s.task(ID)!.qa_cards!;
    await record(s, [read("101", T4, { scenarios: [{ name: "Step 7: section titles", result: "failed" }] })]);
    const after = s.task(ID)!.qa_cards!;
    assert.deepEqual(after.map((c) => [c.url, c.scenarios]), before.map((c) => [c.url, c.scenarios]), "joined by name; the note and the retest stay");
    assert.equal(after[0]!.checked, T4);
    assert.deepEqual(where(s), [["QA", "qa"]]);

    // A read that failed is shown and keeps what was read.
    await record(s, [{ url: url("103"), checked: T4, unreadable: "Trello answered 401" }]);
    const step = (await taskDelivery(s.ctx, { task: ID })).steps.find((x) => x.step.startsWith("Trello #103"))!;
    assert.match(step.fact, /last read failed 2026-10-24 09:00Z: Trello answered 401/);
    assert.deepEqual(where(s), [["QA", "qa"]]);

    // Only the retest's own result and proof finish it.
    await record(s, [read("103", "2026-10-25T09:00:00.000Z", { report: "accepted", scenarios: [{ name: "section titles", result: "passed" }], proof: "report on #103" })]);
    assert.deepEqual(where(s), []);
    assert.equal(s.task(ID)!.status, "done");
  } finally {
    s.stop();
  }
});

test("an accepted report with no result for the block a card needs is not QA passed: reported, skipped and passed stand apart", async () => {
  const s = await done();
  try {
    await updateTask(s.ctx, { task: ID, delivery: { trello: url("104") } });
    await record(s, [read("104", T1, { report: "accepted" })]);
    assert.deepEqual(await statuses(s), [["#104", "reported"]]);
    assert.deepEqual(where(s), [["agent", "qa"]], "someone records what the report shows");
    assert.match(item(s).why, /#104 report accepted, results for this task not recorded/);

    await record(s, [read("104", T2, { scenarios: [{ name: "block 2", result: "skipped", note: "not in the accepted report" }] })]);
    assert.deepEqual(await statuses(s), [["#104", "skipped"]]);
    assert.deepEqual(where(s), [["owner", "qa"]]);
    const view = await taskDelivery(s.ctx, { task: ID });
    assert.deepEqual([view.stage, view.next_by], ["qa_unclear", "owner"]);
    assert.match(view.steps.find((x) => x.step.startsWith("Trello #104"))!.fact, /scenarios: block 2 skipped \(not in the accepted report\)/);

    await record(s, [read("104", T3, { scenarios: [{ name: "block 2", result: "passed" }], proof: "its steps in the report on #104" })]);
    assert.deepEqual(await statuses(s), [["#104", "proven"]]);
    assert.deepEqual(where(s), []);
  } finally {
    s.stop();
  }
});

test("a move never settles a card, an older reading loses no result, and retests that name each other carry nothing", async () => {
  const s = await done();
  try {
    await updateTask(s.ctx, { task: ID, delivery: { trello: url("101") } });
    await record(s, [read("101", T2, { list: "Testing", scenarios: [{ name: "a", result: "passed" }, { name: "b", result: "blocked", note: "no device" }] })]);
    await record(s, [read("101", T3, { list: "Accepted" })]);
    assert.deepEqual(s.task(ID)!.qa_cards![0]!.scenarios, [{ name: "b", result: "blocked", note: "no device" }], "the move drops the pass, never the blocker");
    const older = await updateTask(s.ctx, { task: ID, delivery: { trello_cards: [read("101", T1, { scenarios: [{ name: "b", result: "passed" }] })] } });
    assert.equal(older.ok, false);
    assert.match(older.error, /newer reading/);

    await record(s, [
      read("101", T4, { scenarios: [{ name: "b", result: "failed", retest: url("103") }] }),
      read("103", T4, { scenarios: [{ name: "b", result: "failed", retest: url("101") }] }),
    ]);
    assert.deepEqual(await statuses(s), [["#101", "failed"], ["#103", "failed"]]);
    assert.deepEqual(where(s), [["owner", "qa"]]);
  } finally {
    s.stop();
  }
});

test("the totals are the same however short the lists are asked for", async () => {
  const s = await done();
  try {
    await updateTask(s.ctx, { task: ID, delivery: { trello: url("103") } });
    await record(s, [read("103", T1, { list: "Ready to test" })]);
    const short = readOverview(s.dashboard, { limit: 1 });
    const whole = readOverview(s.dashboard, { limit: 200 });
    assert.deepEqual(short.counts, whole.counts);
    assert.equal(whole.counts.qa, 1);
  } finally {
    s.stop();
  }
});

test("an older reading that names a retest is refused, not dropped; a short queue still shows each actor", async () => {
  const card: QaCard = { url: url("101"), state: "open", checked: T2, scenarios: [{ name: "b", result: "failed" }] };
  assert.equal(lostStatement(card, read("101", T1, { scenarios: [{ name: "b", result: "failed", retest: url("103") }] })), "scenario result");
  assert.equal(lostStatement(card, read("101", T1, { scenarios: [{ name: "b", result: "failed" }] })), "");

  const s = await done();
  try {
    await updateTask(s.ctx, { task: ID, delivery: { trello: url("103") } });
    await record(s, [read("103", T1)]);
    const linked = await updateTask(s.ctx, { task: "TST-DEP01", delivery: { trello: url("104") } });
    assert.equal(linked.ok, true, linked.error);
    const closed = await updateTask(s.ctx, { task: "TST-DEP01", status: "done" });
    assert.equal(closed.ok, true, closed.error);
    const written = await updateTask(s.ctx, { task: "TST-DEP01", delivery: { trello_cards: [read("104", T1, { report: "accepted" })] } });
    assert.equal(written.ok, true, written.error);
    const overview = readOverview(s.dashboard, { limit: 2 });
    assert.deepEqual(overview.queue.map((n) => n.by), ["QA", "agent"]);
  } finally {
    s.stop();
  }
});
