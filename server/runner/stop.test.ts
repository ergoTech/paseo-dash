import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { getTask } from "../api/reads.ts";
import { setup } from "../api/testing.ts";
import { archiveWorkspace, releaseTask, startTask } from "../api/writes.ts";
import { taskView } from "../views.ts";
import { FakeHooks, settled } from "./testing.ts";
import { RunStore } from "./runs.ts";
import { cliStopper, stopProblem } from "./stop.ts";

const PROFILE = { id: "p1", name: "Review", provider: "claude", model: "claude-haiku-5-5", modeId: "default" };

test("a release stops this Mac's agent once; archiving its workspace is a separate step", async () => {
  const stopped: string[] = [];
  const s = await setup({ profiles: [PROFILE] }, { stopAgent: async (id) => (stopped.push(id), { ok: true, error: "" }) });
  try {
    await startTask(s.ctx, { task: "TST-FX001", profile: "Review" });
    const run = s.dashboard.runs!.byTask("TST-FX001")!;
    await settled(() => run.activity === "working");
    assert.equal(taskView(s.dashboard, { task: "TST-FX001" }).actions.archive, false, "a live run's workspace is its run's");
    const released = await releaseTask(s.ctx, { task: "TST-FX001", to: "canceled" });
    assert.equal(released.ok, true, released.error);
    assert.equal(released.agent, "its agent on this Mac is stopped; its chat stays");
    assert.deepEqual(stopped, [run.agentId]);
    assert.ok(run.stoppedAt);
    assert.equal(run.stop?.state, "confirmed");
    assert.equal(await s.dashboard.stopAgentOf(run), "", "a confirmed stop is not repeated");
    // The reconcile pass that sees the run over does not stop it again.
    await s.dashboard.tracker.reconcile();
    assert.deepEqual(stopped, [run.agentId]);
    assert.deepEqual(s.fake.archived, [], "nothing is archived by the release");
    assert.equal(taskView(s.dashboard, { task: "TST-FX001" }).actions.archive, true);
    // An earlier run that reused the same workspace: one archive, both remembered.
    const earlier = { ...run, run_id: "r-earlier", started: "2026-10-01T00:00:00.000Z", agentId: undefined };
    s.dashboard.runs!.put(earlier);
    const archived = await archiveWorkspace(s.ctx, { task: "TST-FX001" });
    assert.deepEqual([archived.ok, archived.archived], [true, 1], archived.error);
    assert.deepEqual(s.fake.archived, [run.workspaceId]);
    assert.ok(s.dashboard.runs!.runs.get("r-earlier")!.workspaceArchivedAt);
    assert.equal(taskView(s.dashboard, { task: "TST-FX001" }).actions.archive, false);
    assert.match((await archiveWorkspace(s.ctx, { task: "TST-FX001" })).error, /No workspace/);
    assert.match((await archiveWorkspace(s.ctx, { task: "TST-TASK1" })).error, /is todo; its next start may reuse the workspace/);
  } finally {
    s.stop();
  }
});

test("a release made on another machine stops this Mac's agent once the plan shows it", async () => {
  const stopped: string[] = [];
  const s = await setup({ profiles: [PROFILE] }, { stopAgent: async (id) => (stopped.push(id), { ok: false, error: "the Paseo CLI was not found" }) });
  try {
    await startTask(s.ctx, { task: "TST-FX001", profile: "Review" });
    const run = s.dashboard.runs!.byTask("TST-FX001")!;
    await settled(() => run.activity === "working");
    // Someone else's release reaches this clone as a plan change.
    await s.sync().record([{ op_id: "op-elsewhere", kind: "release", id: "TST-FX001", run_id: run.run_id, to: "todo", at: new Date().toISOString() }]).outcomes;
    await s.dashboard.tracker.reconcile();
    await settled(() => stopped.length > 0);
    assert.deepEqual(stopped, [run.agentId], "tried once; a failure is logged, not retried on every pass");
    await s.dashboard.tracker.reconcile();
    assert.equal(stopped.length, 1);
  } finally {
    s.stop();
  }
});

test("another machine's release to done, or one made long ago, stops nothing here", async () => {
  const stopped: string[] = [];
  const s = await setup({ profiles: [PROFILE] }, { stopAgent: async (id) => (stopped.push(id), { ok: true, error: "" }) });
  try {
    await startTask(s.ctx, { task: "TST-FX001", profile: "Review" });
    const run = s.dashboard.runs!.byTask("TST-FX001")!;
    await settled(() => run.activity === "working");
    // A release to done reads like a merge in the plan: the agent may well still be talked to.
    await s.sync().record([{ op_id: "op-done", kind: "release", id: "TST-FX001", run_id: run.run_id, to: "done", at: new Date().toISOString() }]).outcomes;
    await s.dashboard.tracker.reconcile();
    assert.deepEqual(stopped, []);

    await startTask(s.ctx, { task: "TST-TASK1", profile: "Review" });
    const old = s.dashboard.runs!.byTask("TST-TASK1")!;
    await settled(() => old.activity === "working");
    // Released long before this machine looked: history from before stops existed, not news.
    await s.sync().record([{ op_id: "op-old", kind: "release", id: "TST-TASK1", run_id: old.run_id, to: "todo", at: "2026-01-01T00:00:00Z" }]).outcomes;
    await s.dashboard.tracker.reconcile();
    assert.deepEqual(stopped, []);
    assert.deepEqual([old.stop?.state, old.stoppedAt], ["skipped", undefined], "not looked at again, and not called stopped");
  } finally {
    s.stop();
  }
});

test("the CLI stopper tries the next place when one has no paseo, and says why it failed", async () => {
  const calls: string[] = [];
  const stop = cliStopper(async (command, args) => {
    calls.push(`${command} ${args.slice(0, 3).join(" ")}`);
    return command === "missing" ? { code: 1, stdout: "", stderr: "spawn missing ENOENT" } : { code: 0, stdout: "{}" };
  }, ["missing", "/opt/paseo"]);
  assert.deepEqual(await stop("a1"), { ok: true, error: "" });
  assert.deepEqual(calls, ["missing agent stop a1", "/opt/paseo agent stop a1"]);
  const none = cliStopper(async () => ({ code: 1, stdout: "", stderr: "spawn x ENOENT" }), ["x"]);
  assert.match((await none("a1")).error, /not found.*stop the agent in its chat/);
  const refused = cliStopper(async () => ({ code: 2, stdout: "", stderr: "Agent not found: a1\nmore" }), ["paseo"]);
  assert.equal((await refused("a1")).error, "paseo agent stop failed: Agent not found: a1");
});

test("a stop with no answer stays unresolved over a reload, is never sent again, and is confirmed once the agent is seen idle", async () => {
  const stopped: string[] = [];
  const s = await setup({ profiles: [PROFILE] }, { stopAgent: async (id) => (stopped.push(id), { ok: false, unknown: true, error: "paseo agent stop gave no answer in 10 s" }) });
  try {
    await startTask(s.ctx, { task: "TST-FX001", profile: "Review" });
    const run = s.dashboard.runs!.byTask("TST-FX001")!;
    await settled(() => run.activity === "working");
    const released = await releaseTask(s.ctx, { task: "TST-FX001", to: "canceled" });
    assert.equal(released.agent, "its agent could not be stopped: paseo agent stop gave no answer in 10 s");
    assert.deepEqual([run.stop?.state, run.stoppedAt], ["unknown", undefined]);

    const reloaded = new RunStore(join(s.dashboard.dataDir, "runs.json")).runs.get(run.run_id)!;
    assert.match(stopProblem(reloaded), /not confirmed.*no answer in 10 s.*may still be at work/);
    assert.match(taskView(s.dashboard, { task: "TST-FX001" }).stop_warning ?? "", /not confirmed/);
    assert.match(getTask(s.ctx, { task: "TST-FX001" }).stop_warning ?? "", /not confirmed/);

    assert.equal(await s.dashboard.stopAgentOf(run), "paseo agent stop gave no answer in 10 s", "a second asker hears it is unresolved");
    await s.dashboard.tracker.reconcile();
    assert.equal(run.stop?.state, "unknown", "the agent is still at work");

    // A turn that starts while the idle snapshot is on its way: the older read confirms nothing.
    const hooks = new FakeHooks(s.fake.api());
    s.dashboard.tracker.register(hooks as never);
    const agent = s.fake.agents.get(run.agentId!)!;
    const api = s.dashboard.paseo!.agents;
    const ref = api.ref.bind(api);
    agent.status = "idle";
    let raced = false;
    api.ref = ((id: string) => {
      const handle = ref(id);
      const refresh = handle.refresh.bind(handle);
      handle.refresh = async () => {
        const snapshot = structuredClone(await refresh());
        if (!raced && id === run.agentId) {
          raced = true;
          agent.status = "running";
          await hooks.fire("agent.turn_started", { agent: { id } });
        }
        return snapshot;
      };
      return handle;
    }) as typeof api.ref;
    await s.dashboard.tracker.reconcile();
    api.ref = ref as typeof api.ref;
    assert.ok(raced);
    assert.deepEqual([run.activity, run.stop?.state, run.stoppedAt], ["working", "unknown", undefined]);
    assert.match(taskView(s.dashboard, { task: "TST-FX001" }).stop_warning ?? "", /not confirmed/);
    assert.match(getTask(s.ctx, { task: "TST-FX001" }).stop_warning ?? "", /not confirmed/);
    assert.deepEqual(stopped, [run.agentId]);

    agent.status = "idle";
    await s.dashboard.tracker.reconcile();
    assert.deepEqual([run.activity, run.stop?.state], ["waiting", "confirmed"]);
    assert.ok(run.stoppedAt);
    assert.equal(taskView(s.dashboard, { task: "TST-FX001" }).stop_warning, undefined);
    assert.deepEqual(stopped, [run.agentId], "one command in all");
    assert.deepEqual(s.fake.archived, [], "its chat and workspace stay");
  } finally {
    s.stop();
  }
});

test("a command ended by its time limit is unknown, and no other place is tried", async () => {
  const calls: string[] = [];
  const stop = cliStopper(async (command) => (calls.push(command), { code: 1, stdout: "", stderr: "Command failed", killed: true }), ["a", "b"]);
  assert.deepEqual(await stop("a1"), { ok: false, unknown: true, error: "paseo agent stop gave no answer in 10 s" });
  assert.deepEqual(calls, ["a"]);
});

test("a failed stop stays unresolved while the agent asks, is left to a newer run that holds the agent, and is confirmed once it is gone", async () => {
  const stopped: string[] = [];
  const s = await setup({ profiles: [PROFILE] }, { stopAgent: async (id) => (stopped.push(id), { ok: false, error: "paseo agent stop failed: no daemon" }) });
  try {
    await startTask(s.ctx, { task: "TST-FX001", profile: "Review" });
    const run = s.dashboard.runs!.byTask("TST-FX001")!;
    await settled(() => run.activity === "working");
    await releaseTask(s.ctx, { task: "TST-FX001", to: "canceled" });
    assert.deepEqual([run.stop?.state, run.stoppedAt], ["failed", undefined]);
    const agent = s.fake.agents.get(run.agentId!)!;

    agent.pendingPermissions = [{ name: "Bash", kind: "tool" }];
    await s.dashboard.tracker.reconcile();
    assert.equal(run.stop?.state, "failed", "asking is not stopped");

    // A newer run holds the same agent: its state says nothing about the old stop, which is no longer shown.
    agent.pendingPermissions = [];
    agent.status = "idle";
    s.dashboard.runs!.put({ ...run, run_id: "r-newer", task: "TST-TASK1", started: "2099-01-01T00:00:00.000Z", stop: undefined });
    await s.dashboard.tracker.reconcile();
    assert.equal(run.stop?.state, "failed");
    assert.equal(taskView(s.dashboard, { task: "TST-FX001" }).stop_warning, undefined);
    s.dashboard.runs!.remove("r-newer");

    s.fake.agents.delete(run.agentId!);
    await s.dashboard.tracker.reconcile();
    assert.deepEqual([run.activity, run.stop?.state], ["stopped", "confirmed"]);
    assert.deepEqual(stopped, [run.agentId]);
  } finally {
    s.stop();
  }
});
