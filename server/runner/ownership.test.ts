import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup } from "../api/testing.ts";
import { releaseTask, startTask } from "../api/writes.ts";
import { Dashboard } from "../dashboard.ts";
import type { PaseoApi } from "../paseo.ts";
import { ForgeCli } from "../tracker/forge.ts";
import { Runner, type LaunchInput } from "./runner.ts";
import { RunStore } from "./runs.ts";
import { FakePaseo, gate } from "./testing.ts";

/**
 * A start acts for its task only while its run holds it. Every test holds Paseo at a chosen call,
 * changes who holds the task there, lets the call answer and reads what the runner did.
 */

const PROFILE = { id: "p1", name: "Review", provider: "claude", model: "claude-haiku-5-5", modeId: "default" };
const NOT_HELD = /no longer held by this run/;
const FILE = "TST-FX001-fix-flaky-login-test.md";

type Setup = Awaited<ReturnType<typeof setup>>;

const stopper = (stopped: string[]) => ({ stopAgent: async (id: string) => (stopped.push(id), { ok: true, error: "" }) });
/** A second start of the task on its branch asks the forge for the released run's PR/MR: there is none. */
const noPrs = () => new ForgeCli(async () => ({ code: 0, stdout: "[]" }));

async function start(s: Setup) {
  const started = await startTask(s.ctx, { task: "TST-FX001", profile: "Review" });
  assert.equal(started.ok, true, started.error);
  return s.dashboard.runs!.runs.get(s.task("TST-FX001")!.run_id!)!;
}

async function release(s: Setup, to: "todo" | "canceled") {
  const released = await releaseTask(s.ctx, { task: "TST-FX001", to });
  assert.equal(released.ok, true, released.error);
}

const agentCreations = (fake: FakePaseo) => fake.calls.filter((c) => c.kind === "agent").map((c) => c.key);
const cards = (fake: FakePaseo, agentId: string) => fake.agents.get(agentId)!.timeline.length;

test("a task canceled while its workspace is being made gets no agent", async () => {
  const workspace = gate();
  const s = await setup({ profiles: [PROFILE], beforeWorkspaceAnswer: workspace.wait });
  try {
    const run = await start(s);
    await workspace.reached;
    await release(s, "canceled");
    workspace.open();
    await s.dashboard.starts!.idle();
    assert.deepEqual(agentCreations(s.fake), []);
    // Stopped, not failed: the autopilot pauses a project on a failed run.
    assert.equal(run.activity, "stopped");
    assert.match(run.error ?? "", NOT_HELD);
    assert.equal(s.task("TST-FX001")!.status, "canceled");
    assert.deepEqual(s.fake.archived, []);
  } finally {
    s.stop();
  }
});

test("a newer run takes the task while the old one's workspace is being made: only the newer one gets an agent", async () => {
  const workspace = gate();
  const stopped: string[] = [];
  const s = await setup({ profiles: [PROFILE], beforeWorkspaceAnswer: workspace.wait }, { ...stopper(stopped), forge: noPrs() });
  try {
    const old = await start(s);
    await workspace.reached;
    await release(s, "todo");
    const newer = await start(s);
    assert.notEqual(newer.run_id, old.run_id);
    workspace.open();
    await s.dashboard.starts!.idle();
    assert.deepEqual(agentCreations(s.fake), [`dashboard:${newer.run_id}:1:agent`]);
    assert.equal(old.activity, "stopped");
    assert.equal(newer.activity, "working", newer.error);
    assert.deepEqual([stopped, s.fake.archived, s.task("TST-FX001")!.status], [[], [], "in_progress"]);
  } finally {
    s.stop();
  }
});

test("an ownership that holds through every wait starts one agent, with its card", async () => {
  const workspace = gate();
  const agent = gate();
  const s = await setup({ profiles: [PROFILE], beforeWorkspaceAnswer: workspace.wait, beforeAgentAnswer: agent.wait });
  try {
    const run = await start(s);
    await workspace.reached;
    workspace.open();
    await agent.reached;
    agent.open();
    await s.dashboard.starts!.idle();
    assert.equal(run.activity, "working", run.error);
    assert.deepEqual(agentCreations(s.fake), [`dashboard:${run.run_id}:1:agent`]);
    assert.equal(cards(s.fake, run.agentId!), 1);
  } finally {
    s.stop();
  }
});

test("a release while the agent is being made: its handle is recorded and only that agent is stopped", async () => {
  const agent = gate();
  const stopped: string[] = [];
  const s = await setup({ profiles: [PROFILE], beforeAgentAnswer: agent.wait }, stopper(stopped));
  try {
    const run = await start(s);
    await agent.reached;
    await release(s, "canceled");
    agent.open();
    await s.dashboard.starts!.idle();
    const [id] = [...s.fake.agents.keys()];
    assert.deepEqual([run.agentId, run.activity, run.attempts[0]!.state], [id, "stopped", "done"]);
    assert.deepEqual(stopped, [id]);
    assert.equal(cards(s.fake, id!), 0);
    assert.deepEqual(s.fake.archived, []);
  } finally {
    s.stop();
  }
});

test("a takeover while the agent is being made stops the old agent and leaves the newer run and its workspace", async () => {
  const agent = gate();
  const stopped: string[] = [];
  const s = await setup({ profiles: [PROFILE], beforeAgentAnswer: agent.wait }, { ...stopper(stopped), forge: noPrs() });
  try {
    const old = await start(s);
    await agent.reached;
    await release(s, "todo");
    const newer = await start(s);
    agent.open();
    await s.dashboard.starts!.idle();
    assert.equal(newer.activity, "working", newer.error);
    assert.equal(old.activity, "stopped");
    assert.notEqual(old.agentId, newer.agentId);
    assert.deepEqual(stopped, [old.agentId]);
    assert.equal(newer.stoppedAt, undefined);
    assert.deepEqual(s.fake.archived, []);
  } finally {
    s.stop();
  }
});

test("a release written here and not yet applied to the plan reads as not known, then as lost", async () => {
  const s = await setup({ profiles: [PROFILE] });
  try {
    const run = await start(s);
    await s.dashboard.starts!.idle();
    assert.equal(s.dashboard.holds(run), true);
    const written = s.sync().record([{ op_id: "op-release", kind: "release", id: "TST-FX001", run_id: run.run_id, to: "todo", at: new Date().toISOString() }]);
    assert.equal(s.dashboard.holds(run), undefined);
    await written.outcomes;
    assert.equal(s.dashboard.holds(run), false);
  } finally {
    s.stop();
  }
});

// ---------------------------------------------------------------- after a restart

const REQUEST = { title: "core:feat/login", source: { kind: "worktree", projectId: "prj_core", action: "branch-off", branchName: "feat/login" } };
const AGENT_REQUEST = { title: "T", prompt: "P", labels: { "dashboard.run": "r-crash" }, config: { provider: "claude" } };

/** The plan as another machine of this person wrote it: the task's file changed on origin. */
function editTask(s: Setup, change: (text: string) => string): void {
  s.f.external("ergo", (root) => {
    const path = join(root, "tasks", FILE);
    writeFileSync(path, change(readFileSync(path, "utf8")));
  });
}

const claimed = (text: string) =>
  text.replace("status: todo\n", "status: in_progress\nrun_id: r-crash\nrun_by: ergo\nrun_host: ergo-mbp\nrun_branch: feat/login\nrun_started: 2026-10-26T08:00:00Z\n");
const canceled = (text: string) => text.replace("status: in_progress\n", "status: canceled\nrun_ended: 2026-10-26T09:00:00Z\n");

/** A machine that stopped mid-start: the claim is in its clone, the run record unfinished. */
async function crashed(state: "workspace" | "agent", workspaceId?: string) {
  const s = await setup({ profiles: [PROFILE] });
  editTask(s, claimed);
  await s.sync().sync();
  s.stop();
  const dataDir = s.dashboard.dataDir;
  const run = {
    run_id: "r-crash",
    space: "TST",
    task: "TST-FX001",
    project: "core",
    projectId: "prj_core",
    branch: "feat/login",
    started: "2026-10-26T08:00:00Z",
    attempts: [{ n: 1, key: "dashboard:r-crash:1", workspaceRequest: REQUEST, agentRequest: AGENT_REQUEST, state, ...(workspaceId ? { workspaceId } : {}) }],
    ...(workspaceId ? { workspaceId } : {}),
    activity: "launching",
    activityAt: "2026-10-26T08:00:00Z",
  };
  writeFileSync(join(dataDir, "runs.json"), JSON.stringify({ version: 1, runs: [run] }));
  return { s, dataDir };
}

function restart(dataDir: string, fake: FakePaseo, stopped: string[] = []) {
  const dashboard = new Dashboard({ dataDir, fetchIntervalMs: 3_600_000, starts: { branchCheckDelayMs: 1 }, ...stopper(stopped) });
  dashboard.attach(fake.api());
  return dashboard;
}

const madeWorkspace = async (fake: FakePaseo) => (await fake.api().workspaces.create({ ...REQUEST, idempotencyKey: "dashboard:r-crash:1" } as never)).id;

test("a restart whose plan lacks the task waits for the claim, then launches once with the original key", async () => {
  const { s, dataDir } = await crashed("workspace");
  // The task's file does not parse, so the plan does not have the task.
  editTask(s, (text) => text.replace("status: in_progress\n", "status: [\n"));
  const fake = new FakePaseo({ profiles: [PROFILE] });
  const restarted = restart(dataDir, fake);
  try {
    await restarted.start();
    const sync = () => restarted.spaces.get("TST")!.sync;
    await sync().sync();
    restarted.starts!.recover();
    await restarted.starts!.idle();
    const run = restarted.runs!.runs.get("r-crash")!;
    assert.deepEqual([fake.calls, run.activity, run.attempts[0]!.state], [[], "launching", "workspace"]);

    editTask(s, (text) => text.replace("status: [\n", "status: in_progress\n"));
    await sync().sync();
    restarted.starts!.recover();
    restarted.starts!.recover();
    await restarted.starts!.idle();
    restarted.starts!.recover();
    await restarted.starts!.idle();
    assert.equal(run.activity, "working", run.error);
    assert.deepEqual(fake.calls.map((c) => c.key), ["dashboard:r-crash:1", "dashboard:r-crash:1:agent"]);
  } finally {
    restarted.stop();
  }
});

test("a restart resumes a start after the first sync: a task canceled or deleted meanwhile creates nothing", async () => {
  const deleted = (s: Setup) => s.f.external("ergo", (root) => rmSync(join(root, "tasks", FILE)));
  for (const change of [(s: Setup) => editTask(s, canceled), deleted]) {
    const { s, dataDir } = await crashed("workspace");
    change(s);
    const fake = new FakePaseo({ profiles: [PROFILE] });
    const restarted = restart(dataDir, fake);
    try {
      await restarted.start();
      // Queued behind the first pass's sync, so that pass has read origin and gone on by now.
      await restarted.spaces.get("TST")!.sync.sync();
      await restarted.starts!.idle();
      const run = restarted.runs!.runs.get("r-crash")!;
      assert.deepEqual([run.activity, run.attempts[0]!.state], ["stopped", "failed"]);
      assert.match(run.error ?? "", NOT_HELD);
      assert.deepEqual(fake.calls, []);
    } finally {
      restarted.stop();
    }
  }
});

test("a release or a takeover while a resumed start reads its branch creates no agent and archives nothing", async () => {
  const taken = (text: string) => text.replace("run_id: r-crash\n", "run_id: r-newer\n");
  for (const change of [canceled, taken]) {
    const branch = gate();
    const fake = new FakePaseo({ profiles: [PROFILE], beforeWorkspaceRefresh: branch.wait });
    const { s, dataDir } = await crashed("workspace", await madeWorkspace(fake));
    const restarted = restart(dataDir, fake);
    try {
      await branch.reached;
      editTask(s, change);
      await restarted.spaces.get("TST")!.sync.sync();
      branch.open();
      await restarted.starts!.idle();
      const run = restarted.runs!.runs.get("r-crash")!;
      assert.equal(run.activity, "stopped");
      assert.match(run.error ?? "", NOT_HELD);
      assert.deepEqual([agentCreations(fake), fake.archived], [[], []]);
    } finally {
      restarted.stop();
    }
  }
});

test("a restart after the agent was asked for records and stops it when the task was released, without asking again", async () => {
  for (const made of [true, false]) {
    const fake = new FakePaseo({ profiles: [PROFILE] });
    const workspaceId = await madeWorkspace(fake);
    if (made) await fake.api().workspaces.ref(workspaceId).agents.create({ ...AGENT_REQUEST, idempotencyKey: "dashboard:r-crash:1:agent" } as never);
    const before = fake.calls.length;
    const { s, dataDir } = await crashed("agent", workspaceId);
    editTask(s, canceled);
    const stopped: string[] = [];
    const restarted = restart(dataDir, fake, stopped);
    try {
      await restarted.start();
      await restarted.spaces.get("TST")!.sync.sync();
      await restarted.starts!.idle();
      const run = restarted.runs!.runs.get("r-crash")!;
      const [agentId] = [...fake.agents.keys()];
      assert.deepEqual([run.activity, run.agentId, stopped], made ? ["stopped", agentId, [agentId]] : ["stopped", undefined, []]);
      assert.deepEqual([fake.calls.length, fake.archived], [before, []]);
    } finally {
      restarted.stop();
    }
  }
});

// ---------------------------------------------------------------- the runner alone

const INPUT: LaunchInput = {
  run_id: "r1",
  space: "TST",
  task: "TST-FX001",
  title: "T",
  project: "core",
  projectId: "prj_core",
  branch: "feat/login",
  base: undefined,
  prompt: "P",
  settings: { provider: "claude", label: "Review", mode: "", modes: [], asks: false, effort: "", efforts: [], modelId: "", model: "", models: [], profiles: [] },
  started: "2026-10-26T08:00:00Z",
};

function alone(paseo: FakePaseo) {
  const answer = { holds: true as boolean | undefined };
  const stopped: string[] = [];
  const released: string[] = [];
  const api: PaseoApi = paseo.api();
  const runner = new Runner({
    store: new RunStore(join(mkdtempSync(join(tmpdir(), "dashboard-runs-")), "runs.json")),
    paseo: () => api,
    holds: () => answer.holds,
    stop: async (run) => (stopped.push(run.agentId!), "no way to stop it"),
    release: (run) => released.push(run.run_id),
  });
  return { runner, api, answer, stopped, released };
}

test("while it cannot be told whether the run holds, nothing is created or settled", async () => {
  const workspace = gate();
  const agent = gate();
  const fake = new FakePaseo({ beforeWorkspaceAnswer: workspace.wait, beforeAgentAnswer: agent.wait });
  const t = alone(fake);
  const run = t.runner.launch(INPUT);
  await workspace.reached;
  t.answer.holds = undefined;
  workspace.open();
  await t.runner.idle();
  assert.deepEqual([agentCreations(fake), run.activity], [[], "launching"]);

  t.answer.holds = true;
  t.runner.recover();
  await agent.reached;
  t.answer.holds = undefined;
  agent.open();
  await t.runner.idle();
  assert.deepEqual([run.agentId, run.activity, run.attempts[0]!.state], [[...fake.agents.keys()][0], "launching", "agent"]);
  assert.equal(cards(fake, run.agentId!), 0);

  t.answer.holds = false;
  t.runner.recover();
  await t.runner.idle();
  assert.deepEqual([t.stopped, run.activity, run.attempts[0]!.state], [[run.agentId], "stopped", "done"]);
  assert.match(run.error ?? "", /its agent could not be stopped: no way to stop it/);
  assert.deepEqual([agentCreations(fake).length, t.released], [1, []]);
});

test("an agent creation that fails after the task was lost releases nothing", async () => {
  const agent = gate();
  const fake = new FakePaseo({ beforeAgentCreate: agent.wait, agentError: "provider unavailable" });
  const t = alone(fake);
  const run = t.runner.launch(INPUT);
  await agent.reached;
  t.answer.holds = false;
  agent.open();
  await t.runner.idle();
  assert.equal(run.activity, "stopped");
  assert.match(run.error ?? "", NOT_HELD);
  assert.deepEqual([t.released, run.released, t.stopped], [[], undefined, []]);
});

test("a failed creation settles nothing while it cannot be told whether the run holds", async () => {
  const agent = gate();
  const fake = new FakePaseo({ beforeAgentCreate: agent.wait, agentError: "provider unavailable" });
  const t = alone(fake);
  const run = t.runner.launch(INPUT);
  await agent.reached;
  t.answer.holds = undefined;
  agent.open();
  await t.runner.idle();
  assert.deepEqual([run.activity, run.attempts[0]!.state, t.released], ["launching", "agent", []]);

  t.answer.holds = true;
  t.runner.recover();
  await t.runner.idle();
  assert.deepEqual([run.activity, t.released], ["failed", ["r1"]]);
});

test("an agent whose creation answer is lost after the task was lost is found and stopped, later if Paseo cannot list it", async () => {
  for (const listFails of [false, true]) {
    const agent = gate();
    const fake = new FakePaseo({ beforeAgentAnswer: agent.wait, failAfterCreate: { agent: 1 } });
    const t = alone(fake);
    const list = t.api.agents.list.bind(t.api.agents);
    let broken = listFails;
    t.api.agents.list = (async (options: never) => {
      if (broken) throw new Error("connection lost");
      return list(options);
    }) as typeof t.api.agents.list;
    const run = t.runner.launch(INPUT);
    await agent.reached;
    t.answer.holds = false;
    agent.open();
    await t.runner.idle();
    if (listFails) {
      assert.deepEqual([run.activity, run.attempts[0]!.state, run.agentId], ["launching", "agent", undefined]);
      broken = false;
      t.runner.recover();
      await t.runner.idle();
    }
    const [agentId] = [...fake.agents.keys()];
    assert.deepEqual([run.activity, run.agentId, t.stopped, t.released], ["stopped", agentId, [agentId], []]);
    assert.equal(agentCreations(fake).length, 1);
  }
});
