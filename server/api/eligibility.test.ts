import { test } from "node:test";
import assert from "node:assert/strict";
import { startCandidates } from "./candidates.ts";
import { readBoard, startCheck } from "./reads.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startPlan } from "./start-set.ts";
import { setup } from "./testing.ts";
import { setManualOnly, updateTask } from "./writes.ts";

type Setup = Awaited<ReturnType<typeof setup>>;

/** One task's codes as the board, start_candidates and start_check say them: the three must agree. */
async function codes(s: Setup, id: string): Promise<string[]> {
  const board = await readBoard(s.ctx, {});
  const card = board.columns.flatMap((c) => c.tasks).find((t) => t.id === id)!;
  const fromBoard = (card.eligibility ?? []).map((r) => r.code);
  const row = (await startCandidates(s.ctx, { limit: 100 })).tasks.find((t) => t.id === id)!;
  assert.deepEqual(row.codes, fromBoard, `${id}: start_candidates and the board`);
  const check = await startCheck(s.ctx, { task: id });
  assert.deepEqual(check.reasons.map((r) => r.code), fromBoard, `${id}: start_check and the board`);
  for (const reason of check.reasons) assert.ok(reason.reason && reason.next, `${id}: ${reason.code} says why and what next`);
  return fromBoard;
}

test("an unmapped site task stays in Ready, and every read says it is not mapped here, with the next step", async () => {
  const s = await setup();
  try {
    const card = (await readBoard(s.ctx, {})).columns.find((c) => c.column === "ready")!.tasks.find((t) => t.id === "TST-ST001")!;
    assert.deepEqual(card.eligibility?.map((r) => [r.code, r.kind]), [["not_mapped", "local"]]);
    assert.deepEqual(await codes(s, "TST-ST001"), ["not_mapped"]);
    const check = await startCheck(s.ctx, { task: "TST-ST001" });
    assert.equal(check.decision, "refused");
    assert.match(check.next, /open the project in Paseo on this Mac/);
    const plan = await startPlan(s.ctx, { tasks: ["TST-ST001"] });
    assert.equal(plan.tasks[0]!.next, check.next, "start_plan names the same next step");
  } finally {
    s.dashboard.stop();
  }
});

test("a startable task has no reason: unknown until the check, which says it can start", async () => {
  const s = await setup();
  try {
    assert.deepEqual(await codes(s, "TST-TASK2"), []);
    assert.equal((await startCheck(s.ctx, { task: "TST-TASK2" })).decision, "can_start");
  } finally {
    s.dashboard.stop();
  }
});

test("a dependency, a person's label, a requirement, a question and Manual only are told apart", async () => {
  const s = await setup();
  try {
    assert.deepEqual(await codes(s, "TST-DEP01"), ["dependencies"]);

    assert.equal((await updateTask(s.ctx, { task: "TST-TASK2", requires: [{ kind: "device", reason: "an iPhone to check on" }] })).error, "");
    assert.deepEqual(await codes(s, "TST-TASK2"), ["requirement"]);

    assert.equal((await updateTask(s.ctx, { task: "TST-TASK2", requires: [], brief: "Do it.\n\n## Open questions\n\n- [ ] which grace period?" })).error, "");
    assert.deepEqual(await codes(s, "TST-TASK2"), ["open_question"]);
  } finally {
    s.dashboard.stop();
  }
});

test("a person's label and Manual only are manual exceptions, said the same way everywhere", async () => {
  const s = await setup();
  try {
    s.f.external("ergo", (root) => {
      const space = join(root, "space.yaml");
      writeFileSync(space, `${readFileSync(space, "utf8")}defaults:\n  human_labels: [ops]\n`);
      writeFileSync(
        join(root, "tasks", "TST-0PS01-ops-thing.md"),
        "---\nid: TST-0PS01\ntype: task\ntitle: Ops thing\nstatus: todo\nproject: core\nlabels: [ops]\n---\n\n## Brief\n\nDo it.\n",
      );
    });
    await s.sync().sync();
    assert.deepEqual(await codes(s, "TST-0PS01"), ["human_label"]);
    assert.equal((await setManualOnly(s.ctx, { task: "TST-FX001", manual_only: true })).error, "");
    assert.deepEqual(await codes(s, "TST-FX001"), ["manual_only"]);
  } finally {
    s.dashboard.stop();
  }
});

test("a live chat outside the dashboard is a local refusal; before Paseo was asked the board says nothing", async () => {
  const s = await setup();
  try {
    s.fake.agents.set("ext-1", { id: "ext-1", workspaceId: "ws-ext-1", request: {}, labels: {}, timeline: [], history: [], status: "idle", pendingPermissions: [], lastError: null, archivedAt: null, title: "hub: finish tst-task2 today" });
    s.dashboard.outsideChats.invalidate();
    // start_candidates lists Paseo's chats; the board only reads that listing.
    await s.dashboard.outsideChats.read(0);
    assert.deepEqual(await codes(s, "TST-TASK2"), ["outside_chat"]);
  } finally {
    s.dashboard.stop();
  }
});

test("a usage limit is an automatic hold: the task stays startable by a person", async () => {
  const s = await setup();
  try {
    const autopilot = s.dashboard.autopilot!;
    const read = autopilot.read.bind(autopilot);
    autopilot.read = () => ({ ...read(), limits: [{ provider: "claude", until: "2099-01-01T00:00:00.000Z", source: "an agent met it" }] });
    assert.deepEqual(await codes(s, "TST-TASK2"), ["usage_limit"]);
    const check = await startCheck(s.ctx, { task: "TST-TASK2" });
    assert.equal(check.decision, "can_start");
    assert.equal(check.reasons[0]!.kind, "automatic");
  } finally {
    s.dashboard.stop();
  }
});

test("the usage floor is said only from a recent look, never from an old reading", async () => {
  const s = await setup();
  try {
    const autopilot = s.dashboard.autopilot!;
    let clock = new Date("2026-11-15T10:00:00.000Z");
    autopilot.now = () => clock;
    let hold = "too little left";
    autopilot.floorFor = async () => ({ hold, left: "" });
    autopilot.setFloor(80);
    // The board does not wait for the usage; it says what the last look found.
    await autopilot.lookAtFloor();
    assert.deepEqual(await codes(s, "TST-TASK2"), ["usage_floor"]);
    // The window reset: an old look says nothing, and the next one says what is so.
    hold = "";
    clock = new Date("2026-11-15T10:05:00.000Z");
    assert.equal(autopilot.freshFloorHold(), "");
    assert.deepEqual(await codes(s, "TST-TASK2"), []);
  } finally {
    s.dashboard.stop();
  }
});

test("an unmapped task with an outside chat is refused for its project, and the next step is about that", async () => {
  const s = await setup();
  try {
    s.fake.agents.set("ext-1", { id: "ext-1", workspaceId: "ws-ext-1", request: {}, labels: {}, timeline: [], history: [], status: "idle", pendingPermissions: [], lastError: null, archivedAt: null, title: "hub: finish tst-st001 today" });
    s.dashboard.outsideChats.invalidate();
    await s.dashboard.outsideChats.read(0);
    assert.deepEqual(await codes(s, "TST-ST001"), ["outside_chat", "not_mapped"]);
    assert.match((await startCheck(s.ctx, { task: "TST-ST001" })).next, /open the project in Paseo on this Mac/);
  } finally {
    s.dashboard.stop();
  }
});

test("an open board keeps saying the floor across its refreshes, looking again on its own", async () => {
  const s = await setup();
  try {
    const autopilot = s.dashboard.autopilot!;
    let clock = new Date("2026-11-15T10:00:00.000Z");
    autopilot.now = () => clock;
    let looks = 0;
    autopilot.floorFor = async () => (looks++, { hold: "too little left", left: "" });
    autopilot.setFloor(80);
    const said = async () => (await readBoard(s.ctx, {})).columns.flatMap((c) => c.tasks).find((t) => t.id === "TST-TASK2")!.eligibility?.map((r) => r.code) ?? [];
    await said();
    for (let refresh = 1; refresh <= 3; refresh += 1) {
      clock = new Date(clock.getTime() + 61_000);
      assert.deepEqual(await said(), ["usage_floor"], `refresh ${refresh}`);
    }
    assert.ok(looks >= 4, `each refresh looks again (${looks})`);
  } finally {
    s.dashboard.stop();
  }
});
