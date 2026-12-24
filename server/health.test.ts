import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./api/testing.ts";
import { startTask } from "./api/writes.ts";
import { healthOf, QUIET_MS, readHealth, STALE_MS } from "./health.ts";
import type { RunRecord } from "./runner/runs.ts";
import { settled } from "./runner/testing.ts";
import { RUN_EVENTS, tokensOf } from "./tracker/tracker.ts";

/**
 * Run health (JOBBY-T9BD5): one controlled clock for the tracker, the follower and the read, so long
 * silence, a dead agent, stale telemetry, a sub-agent, a check and a prompt read apart.
 */

const HOST = "ergo-mbp";
const TOKEN = `ghp_${"a1".repeat(18)}`;

async function started() {
  const clock = { at: Date.parse("2026-11-20T10:00:00.000Z") };
  const stopped: string[] = [];
  const fail = { read: "" };
  const s = await setup(
    {
      profiles: [{ id: "p1", name: "Review", provider: "claude", model: "claude-haiku-5-5", modeId: "default" }],
      beforeAgentRefresh: async () => {
        if (fail.read) throw new Error(fail.read);
      },
    },
    {
      stopAgent: async (id) => (stopped.push(id), { ok: true, error: "" }),
      tracker: { now: () => new Date(clock.at), log: () => undefined },
      follower: { now: () => clock.at },
    },
  );
  assert.equal((await startTask(s.ctx, { task: "TST-FX001", profile: "Review" })).ok, true);
  const run = s.dashboard.runs!.byTask("TST-FX001")!;
  await settled(() => Boolean(run.agentId) && run.activity !== "launching" && s.fake.subscribers.has(run.agentId!));
  const agent = s.fake.agents.get(run.agentId!)!;
  agent.status = "running";
  s.dashboard.tracker.signals.clear();
  // The start ran on the real clock: the state it left is dated by the test's clock.
  run.activityAt = new Date(clock.at).toISOString();
  const read = () => healthOf(s.dashboard, s.task("TST-FX001")!, HOST, clock.at)!;
  const reconcile = () => s.dashboard.tracker.reconcile();
  const call = (status: string) =>
    s.fake.subscribers.get(run.agentId!)!({ event: { type: "timeline", item: { type: "tool_call", callId: "c1", name: "Bash", status, detail: { type: "shell", command: "make all" } }, timestamp: new Date(clock.at).toISOString() } });
  const advance = (span: number) => (clock.at += span);
  return { s, run: run as RunRecord, agent, clock, stopped, fail, read, reconcile, call, advance };
}

test("after a reload nothing is claimed until the agent is read; missing counters stay missing", async () => {
  const t = await started();
  try {
    assert.equal(t.read().state, "unverified");
    assert.equal(t.read().checkedAt, "");
    await t.reconcile();
    assert.equal(t.read().state, "working");
    assert.equal(t.read().checkedAt, new Date(t.clock.at).toISOString());
    assert.equal(t.read().tokens, null);
    assert.match(t.read().attempt, /^1 \(/);
  } finally {
    t.s.stop();
  }
});

test("long silence is quiet, a long call is not, and an unread agent is stale", async () => {
  const t = await started();
  try {
    await t.reconcile();
    t.advance(QUIET_MS + 60_000);
    assert.equal(t.read().state, "stale", "no read for longer than STALE_MS says nothing about the agent");
    await t.reconcile();
    assert.equal(t.read().state, "quiet");
    t.call("running");
    t.advance(2 * 3_600_000);
    await t.reconcile();
    assert.equal(t.read().state, "running_call");
    assert.match(t.read().note, /shell call is running for 2 h 0 min/);
    t.call("completed");
    assert.equal(t.read().state, "working");
  } finally {
    t.s.stop();
  }
});

test("a failing read changes nothing about the run and stops nothing", async () => {
  const t = await started();
  try {
    await t.reconcile();
    t.fail.read = `daemon unreachable, token ${TOKEN}`;
    const activity = t.run.activity;
    t.advance(STALE_MS + 1);
    for (let i = 0; i < RUN_EVENTS * 2; i += 1) await t.reconcile();
    const health = t.read();
    assert.equal(health.state, "stale");
    assert.match(health.monitorError, /daemon unreachable/);
    assert.ok(!JSON.stringify(health).includes(TOKEN), "the diagnostic is redacted");
    assert.equal(t.run.activity, activity);
    assert.deepEqual(t.stopped, []);
    assert.equal(health.events.filter((e) => e.text.startsWith("reading its agent failed")).length, 1, "a repeated failure is one event");
    t.fail.read = "";
    await t.reconcile();
    assert.equal(t.read().state, "working");
    assert.equal(t.read().monitorError, "");
  } finally {
    t.s.stop();
  }
});

test("a prompt, a sub-agent, a pending check and a dead agent each read as themselves", async () => {
  const t = await started();
  try {
    await t.reconcile();
    t.agent.pendingPermissions = [{ kind: "tool", title: `run with API_TOKEN=${TOKEN}` }];
    await t.reconcile();
    assert.equal(t.read().state, "permission");
    assert.ok(!t.read().note.includes(TOKEN));

    t.agent.pendingPermissions = [];
    await t.reconcile();
    t.advance(QUIET_MS + 60_000);
    await t.reconcile();
    t.s.dashboard.waits.facts.set(t.run.run_id, { at: t.clock.at, working: 1 });
    assert.equal(t.read().state, "child");
    t.s.dashboard.waits.facts.set(t.run.run_id, { at: t.clock.at, working: 0, checks: "pending" });
    assert.equal(t.read().state, "check");
    t.s.dashboard.waits.facts.set(t.run.run_id, { at: t.clock.at - STALE_MS - 1, working: 1 });
    assert.equal(t.read().state, "quiet", "an old sub-agent reading is no evidence");

    t.agent.gone = true;
    await t.reconcile();
    assert.equal(t.read().state, "gone");
    assert.equal(t.read().nextCheck, "");
    assert.ok(t.read().events.length <= RUN_EVENTS);
  } finally {
    t.s.stop();
  }
});

test("a run without a record here reads as another machine's; only reported counters are shown", async () => {
  const t = await started();
  try {
    t.s.dashboard.runs!.remove(t.run.run_id);
    const task = t.s.task("TST-FX001")!;
    const other = healthOf(t.s.dashboard, task, "another-mac", t.clock.at)!;
    assert.equal(other.state, "elsewhere");
    assert.equal(other.host, HOST);
    assert.equal(healthOf(t.s.dashboard, task, HOST, t.clock.at)!.state, "unverified");
    assert.deepEqual(tokensOf({ inputTokens: 12, outputTokens: 0, totalCostUsd: Number.NaN }), { input: 12, output: 0 });
    assert.equal(tokensOf({}), undefined);
    assert.equal(readHealth(t.s.ctx, { task: "TST-NONE" }).error, "No task TST-NONE.");
  } finally {
    t.s.stop();
  }
});

test("an old sub-agent prompt and a call from an ended turn are no evidence", async () => {
  const t = await started();
  try {
    await t.reconcile();
    const asking = { kind: "question" as const, text: "Which bucket?", agentId: "child" };
    t.s.dashboard.waits.facts.set(t.run.run_id, { at: t.clock.at - 1, working: 0, asking });
    assert.equal(t.read().state, "working", "read before the turn now running");
    t.s.dashboard.waits.facts.set(t.run.run_id, { at: t.clock.at, working: 0, asking });
    assert.equal(t.read().state, "question");
    t.advance(STALE_MS + 1);
    assert.equal(t.read().state, "stale");
    await t.reconcile();
    assert.equal(t.read().state, "working");
    t.call("running");
    assert.equal(t.read().state, "running_call");
    t.advance(1000);
    await t.s.dashboard.follower.turnEnded(t.run.run_id);
    assert.notEqual(t.read().state, "running_call");
  } finally {
    t.s.stop();
  }
});
