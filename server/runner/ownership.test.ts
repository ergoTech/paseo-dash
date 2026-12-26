import "../../scripts/test-tmp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup } from "../api/testing.ts";
import { readHolds, releaseTasks } from "../api/holds.ts";
import { getTask } from "../api/reads.ts";
import { mayHaveAgent, releaseTask, startTask, unidentifiedAgent } from "../api/writes.ts";
import { waitState } from "../needs.ts";
import { Dashboard } from "../dashboard.ts";
import type { PaseoApi } from "../paseo.ts";
import { ForgeCli } from "../tracker/forge.ts";
import { Runner, type LaunchInput } from "./runner.ts";
import { RunStore } from "./runs.ts";
import { FakePaseo, gate, settled } from "./testing.ts";

/**
 * A start acts for its task only while its run holds it. Every test holds Paseo at a chosen call,
 * changes who holds the task there, lets the call answer and reads what the runner did.
 */

const PROFILE = { id: "p1", name: "Review", provider: "claude", model: "claude-haiku-5-5", modeId: "default" };
const NOT_HELD = /no longer held by this run/;
const FILE = "TST-FX001-fix-flaky-login-test.md";

type Setup = Awaited<ReturnType<typeof setup>>;

/** A stop command that records the agent it was sent for and answers as told: "" is success. */
const stopper = (stopped: string[], error = "") => ({ stopAgent: async (id: string) => (stopped.push(id), { ok: !error, error }) });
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

function alone(paseo: FakePaseo, agentChecks?: number) {
  const answer = { holds: true as boolean | undefined };
  const stopped: string[] = [];
  const released: string[] = [];
  const api: PaseoApi = paseo.api();
  const path = join(mkdtempSync(join(tmpdir(), "dashboard-runs-")), "runs.json");
  /** A runner over what runs.json holds, as a reloaded plugin makes one. */
  const restart = () => {
    const store = new RunStore(path);
    const runner = new Runner({
      store,
      paseo: () => api,
      holds: () => answer.holds,
      stop: async (run) => (stopped.push(run.agentId!), "no way to stop it"),
      release: (run) => released.push(run.run_id),
      ...(agentChecks ? { agentChecks } : {}),
    });
    return { store, runner };
  };
  return { ...restart(), restart, api, answer, stopped, released };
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
  assert.deepEqual([t.stopped, run.activity, run.attempts[0]!.state], [[run.agentId], "working", "done"]);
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
    assert.deepEqual([run.activity, run.agentId, t.stopped, t.released], ["working", agentId, [agentId], []], "its stop failed, so it is not called stopped");
    assert.equal(agentCreations(fake).length, 1);
  }
});

// ---------------------------------------------------------------- an agent Paseo gave no clear answer about

/** The runner alone, with the label list in the test's hands. */
function unclear(fake: FakePaseo, agentChecks = 3) {
  const t = alone(fake, agentChecks);
  const list = t.api.agents.list.bind(t.api.agents);
  const paseo = { listFails: false, hidden: false, reads: 0 };
  t.api.agents.list = (async (options: never) => {
    paseo.reads += 1;
    if (paseo.listFails) throw new Error("connection lost");
    const listed = await list(options);
    return paseo.hidden ? { ...listed, entries: [] } : listed;
  }) as typeof t.api.agents.list;
  const recover = async (runner = t.runner) => {
    runner.recover();
    await runner.idle();
  };
  return { ...t, paseo, recover };
}

const lostAnswer = () => new FakePaseo({ failAfterCreate: { agent: 1 } });

/** A second agent under the run's label, as a hand or a fault would leave it. */
function labelled(fake: FakePaseo, id: string, workspaceId: string) {
  const [first] = [...fake.agents.values()];
  fake.agents.set(id, { ...first!, id, workspaceId, archivedAt: null });
}

test("a lost answer and an unavailable list keep the claim, say why, and adopt the agent once it is listed", async () => {
  const fake = lostAnswer();
  const t = unclear(fake);
  t.paseo.listFails = true;
  const run = t.runner.launch(INPUT);
  await t.runner.idle();
  assert.deepEqual([run.activity, run.attempts[0]!.state, run.agentId, t.released, run.released], ["launching", "agent", undefined, [], undefined]);
  assert.match(run.error ?? "", /^The task stays claimed.*looks again after each sync.*no clear answer.*agent creation outcome unknown.*could not list its agents: connection lost/);

  t.paseo.listFails = false;
  await t.recover();
  const [agentId] = [...fake.agents.keys()];
  assert.deepEqual([run.activity, run.agentId, run.error, run.attempts[0]!.unclear, run.attempts[0]!.state], ["working", agentId, undefined, undefined, "done"]);
  assert.deepEqual([agentCreations(fake).length, t.released, cards(fake, agentId!)], [1, [], 1]);
});

test("an empty list proves nothing: the agent is looked for a bounded number of times and never asked again", async () => {
  const fake = lostAnswer();
  const t = unclear(fake);
  t.paseo.hidden = true;
  const run = t.runner.launch(INPUT);
  await t.runner.idle();
  assert.equal(run.activity, "launching");
  assert.match(run.error ?? "", /looks again after each sync.*lists no agent of this run yet/);
  await t.recover();
  await t.recover();
  assert.equal(run.activity, "failed");
  assert.match(run.error ?? "", /^Reload the plugin to look again, or release the task to todo/);
  const reads = t.paseo.reads;
  await t.recover();
  assert.deepEqual([t.paseo.reads, t.released, run.released], [reads, [], undefined], "the reads are spent");

  // A restart reads again, from what runs.json kept, and adopts the agent that shows up late.
  t.paseo.hidden = false;
  const restarted = t.restart();
  await t.recover(restarted.runner);
  const after = restarted.store.runs.get("r1")!;
  assert.deepEqual([after.activity, after.agentId, after.error], ["working", [...fake.agents.keys()][0], undefined]);
  assert.equal(agentCreations(fake).length, 1);
});

test("an agent listed in another workspace is not adopted and does not let the claim go", async () => {
  const fake = new FakePaseo({ failAfterCreate: { agent: 1 } });
  const t = unclear(fake);
  t.paseo.listFails = true;
  const run = t.runner.launch(INPUT);
  await t.runner.idle();
  const [agent] = [...fake.agents.values()];
  const right = agent!.workspaceId;
  agent!.workspaceId = "wks_elsewhere";
  t.paseo.listFails = false;
  await t.recover();
  assert.deepEqual([run.activity, run.agentId, t.released], ["launching", undefined, []]);
  assert.match(run.error ?? "", /outside its workspace/);

  agent!.workspaceId = right;
  await t.recover();
  assert.equal(run.agentId, agent!.id);
});

test("several agents of one run wait for a person; the only one left unarchived is then adopted", async () => {
  const fake = lostAnswer();
  const t = unclear(fake);
  t.paseo.listFails = true;
  const run = t.runner.launch(INPUT);
  await t.runner.idle();
  const [first] = [...fake.agents.values()];
  labelled(fake, "agent-twin", first!.workspaceId);
  t.paseo.listFails = false;
  await t.recover();
  assert.deepEqual([run.activity, run.agentId, t.released, t.stopped], ["failed", undefined, [], []]);
  assert.match(run.error ?? "", new RegExp(`^Leave one of this run's agents unarchived.*2 agents of this run \\(${first!.id}, agent-twin\\)`));

  fake.agents.get("agent-twin")!.archivedAt = "2026-10-26T09:00:00Z";
  await t.recover();
  assert.deepEqual([run.activity, run.agentId, agentCreations(fake).length], ["working", first!.id, 1]);
});

test("a release of a task with several agents of its run ends the start and names them", async () => {
  const fake = lostAnswer();
  const t = unclear(fake);
  t.paseo.listFails = true;
  const run = t.runner.launch(INPUT);
  await t.runner.idle();
  labelled(fake, "agent-twin", [...fake.agents.values()][0]!.workspaceId);
  t.paseo.listFails = false;
  t.answer.holds = false;
  await t.recover();
  assert.deepEqual([run.activity, run.attempts[0]!.state, run.attempts[0]!.unclear, t.released], ["stopped", "failed", undefined, []]);
  assert.match(run.error ?? "", /no longer held.*agent-twin.*stop them there/);
});

test("an unclear start holds its task and says so; after a release the old run's record stays as it was", async () => {
  const s = await setup({ profiles: [PROFILE], failAfterCreate: { agent: 1 } }, { forge: noPrs(), ...stopper([]) });
  try {
    const api = s.dashboard.paseo!;
    const list = api.agents.list.bind(api.agents);
    // Only the run-label lookup: the start's own check for outside chats still answers.
    api.agents.list = (async (options: { filter?: { labels?: Record<string, string> } }) => {
      if (options?.filter?.labels?.["dashboard.run"]) throw new Error("connection lost");
      return list(options as never);
    }) as typeof api.agents.list;
    const old = await start(s);
    await s.dashboard.starts!.idle();
    assert.equal(s.task("TST-FX001")!.status, "in_progress");
    assert.equal(s.task("TST-FX001")!.run_ended, undefined);
    assert.match(getTask(s.ctx, { task: "TST-FX001" }).activity, /^launching on this Mac: The task stays claimed.*no clear answer/);
    const hold = readHolds(s.ctx, { items: [{ task: "TST-FX001", to: "todo", revision: "" }] });
    const row = hold.holds.find((h) => h.id === "TST-FX001")!;
    assert.deepEqual([row.class, row.to], ["live", ""]);
    assert.match(row.evidence, /may have made an agent/);
    assert.match(readHolds(s.ctx, { items: [{ task: "TST-FX001", to: "todo", revision: row.revision }] }).agents, /1 start may have made an agent/);
    await assert.rejects(s.dashboard.removeSpace("TST", "ergo-mbp"), /not known whether the start of .* made its agent; release the task first/);
    const state = waitState(s.dashboard, s.task("TST-FX001")!, "ergo-mbp");
    assert.match(state.note, /no clear answer/);
    assert.equal(state.state, "launching");
    assert.equal((await startTask(s.ctx, { task: "TST-FX001", profile: "Review" })).ok, false, "the claim is held");

    api.agents.list = list;
    const released = await releaseTask(s.ctx, { task: "TST-FX001", to: "todo" });
    assert.equal(released.ok, true, released.error);
    assert.match(released.agent, /^its agent could not be identified.*one or more may still be at work.*check Paseo/);
    await s.dashboard.starts!.idle();
    s.dashboard.starts!.recover();
    await s.dashboard.starts!.idle();
    const kept = structuredClone(old);
    // The person stopped the agent the old start left; only then does the task start again.
    for (const agent of s.fake.agents.values()) agent.status = "idle";
    const newer = await start(s);
    await s.dashboard.starts!.idle();
    assert.notEqual(newer.run_id, old.run_id);
    assert.deepEqual(s.dashboard.runs!.runs.get(old.run_id), kept);
  } finally {
    s.stop();
  }
});

test("a refusal Paseo states releases the claim even when the list cannot be read", async () => {
  const fake = new FakePaseo({ agentError: "provider unavailable" });
  const t = unclear(fake);
  t.paseo.listFails = true;
  const run = t.runner.launch(INPUT);
  await t.runner.idle();
  assert.deepEqual([run.activity, t.released, run.released, run.attempts[0]!.state], ["failed", ["r1"], true, "failed"]);
  assert.match(run.error ?? "", /^Starting the agent failed: provider unavailable/);
});

test("an interrupted start whose list cannot be read is left unclear, not sent again", async () => {
  const made = new FakePaseo({ beforeAgentAnswer: () => new Promise<void>(() => {}) });
  const first = unclear(made);
  const run = first.runner.launch(INPUT);
  await settled(() => made.agents.size === 1);
  assert.equal(run.attempts[0]!.state, "agent");

  // The plugin went away mid-call; the next one finds the attempt unfinished.
  const restarted = first.restart();
  first.paseo.listFails = true;
  await first.recover(restarted.runner);
  const after = restarted.store.runs.get("r1")!;
  assert.deepEqual([after.activity, after.agentId, agentCreations(made).length], ["launching", undefined, 1]);
  first.paseo.listFails = false;
  await first.recover(restarted.runner);
  assert.deepEqual([after.activity, after.agentId, agentCreations(made).length], ["working", [...made.agents.keys()][0], 1]);
});

test("an interrupted start whose workspace left the run's branch is kept: nothing is archived, released or asked again", async () => {
  const held = gate();
  const made = new FakePaseo({ beforeAgentCreate: held.wait });
  const first = unclear(made);
  first.runner.launch(INPUT);
  await held.reached;
  [...made.workspaces.values()][0]!.branch = "feat/moved";
  const restarted = first.restart();
  await first.recover(restarted.runner);
  const after = restarted.store.runs.get("r1")!;
  assert.deepEqual([after.activity, after.released, first.released, made.archived, agentCreations(made)], ["launching", undefined, [], [], []]);
  assert.match(after.error ?? "", /no longer on feat\/login/);
});

test("a workspace that cannot be read before the agent is asked for releases the claim: nothing was sent", async () => {
  const fake = new FakePaseo();
  const t = unclear(fake);
  const ref = t.api.workspaces.ref.bind(t.api.workspaces);
  t.api.workspaces.ref = ((id: string) => ({
    ...ref(id),
    refresh: async () => {
      throw new Error("connection lost");
    },
  })) as typeof t.api.workspaces.ref;
  const run = t.runner.launch(INPUT);
  await t.runner.idle();
  assert.deepEqual([run.activity, run.attempts[0]!.state, t.released, agentCreations(fake)], ["failed", "failed", ["r1"], []]);
});

/** A dashboard start whose answer was lost while the run-label lookup is down, and the lookup's switch. */
async function unclearStart(options: { agentChecks?: number; stopped?: string[]; stopError?: string } = {}) {
  const stopped = options.stopped ?? [];
  const s = await setup({ profiles: [PROFILE], failAfterCreate: { agent: 1 } }, { starts: { branchCheckDelayMs: 1, agentChecks: options.agentChecks }, ...stopper(stopped, options.stopError) });
  const api = s.dashboard.paseo!;
  const list = api.agents.list.bind(api.agents);
  const lookup = { fails: true };
  api.agents.list = (async (input: { filter?: { labels?: Record<string, string> } }) => {
    if (lookup.fails && input?.filter?.labels?.["dashboard.run"]) throw new Error("connection lost");
    return list(input as never);
  }) as typeof api.agents.list;
  const run = await start(s);
  await s.dashboard.starts!.idle();
  const recover = async () => {
    s.dashboard.starts!.recover();
    await s.dashboard.starts!.idle();
  };
  const hold = () => readHolds(s.ctx, {}).holds.find((h) => h.id === "TST-FX001")!;
  return { s, run, lookup, recover, hold, stopped };
}

test("holds lists an unclear start as live while it is looked for and as failed once a person has to act", async () => {
  const t = await unclearStart({ agentChecks: 2 });
  try {
    const pending = t.hold();
    assert.deepEqual([t.run.activity, pending.class, pending.to, pending.automatic], ["launching", "live", "", false]);
    assert.match(pending.next, /^wait: this Mac looks again/);
    await t.recover();
    const final = t.hold();
    assert.deepEqual([t.run.activity, final.class, final.to, final.automatic], ["failed", "failed", "", false]);
    assert.match(final.next, /^look in Paseo/);
    assert.notEqual(final.revision, pending.revision, "a release read while it was pending is stale");
  } finally {
    t.s.stop();
  }
});

test("releasing a task with several agents of its run warns, and stops and adopts none", async () => {
  const t = await unclearStart();
  try {
    const [first] = [...t.s.fake.agents.values()];
    labelled(t.s.fake, "agent-twin", first!.workspaceId);
    t.lookup.fails = false;
    await t.recover();
    assert.deepEqual([t.run.activity, t.hold().class], ["failed", "failed"]);
    const released = await releaseTask(t.s.ctx, { task: "TST-FX001", to: "canceled" });
    assert.equal(released.ok, true, released.error);
    assert.match(released.agent, new RegExp(`could not be identified.*lists several.*\\(${first!.id}, agent-twin\\).*one or more may still be at work`));
    await t.recover();
    assert.deepEqual([t.stopped, t.run.agentId], [[], undefined]);
    assert.match(t.run.error ?? "", /agent-twin.*stop them there/);
  } finally {
    t.s.stop();
  }
});

test("a batch release of an unclear start warns on its item, on a retry of its key too", async () => {
  const t = await unclearStart();
  try {
    const batch = { key: "k-unclear", items: [{ task: "TST-FX001", to: "todo" as const, revision: t.hold().revision }] };
    const first = await releaseTasks(t.s.ctx, batch);
    assert.equal(first.ok, true, first.error);
    assert.match(first.items[0]!.agent, /could not be identified/);
    const again = await releaseTasks(t.s.ctx, batch);
    assert.equal(again.items[0]!.agent, first.items[0]!.agent);
  } finally {
    t.s.stop();
  }
});

test("a queued release of an unclear start warns in the unknown answer", async () => {
  const t = await unclearStart();
  try {
    await assert.rejects(releaseTask({ ...t.s.ctx, writeWaitMs: 0 }, { task: "TST-FX001", to: "todo" }), /change is queued.*agent of this run may be at work and none was stopped: check Paseo/);
    await t.s.settle();
  } finally {
    t.s.stop();
  }
});

test("a release while the agent is being asked for warns; with a known agent or none asked it reads as before", async () => {
  for (const [at, expected] of [
    ["beforeWorkspaceAnswer", /^$/],
    ["beforeAgentAnswer", /^its agent could not be identified yet.*only if it later gets exactly one/],
    ["none", /^its agent on this Mac is stopped; its chat stays$/],
  ] as const) {
    const held = gate();
    const stopped: string[] = [];
    const s = await setup({ profiles: [PROFILE], ...(at === "none" ? {} : { [at]: held.wait }) }, stopper(stopped));
    try {
      await start(s);
      if (at === "none") await s.dashboard.starts!.idle();
      else await held.reached;
      const released = await releaseTask(s.ctx, { task: "TST-FX001", to: "todo" });
      assert.equal(released.ok, true, released.error);
      assert.match(released.agent, expected, at);
      held.open();
      await s.dashboard.starts!.idle();
      // The late handle is stopped once; no agent means nothing to stop.
      assert.deepEqual(stopped, [...s.fake.agents.keys()], at);
    } finally {
      s.stop();
    }
  }
});

/** A queued batch release of the unclear start, then the same key again once the plan took it. */
async function queuedBatch(t: Awaited<ReturnType<typeof unclearStart>>) {
  const batch = { key: "k-queued", items: [{ task: "TST-FX001", to: "todo" as const, revision: t.hold().revision }] };
  const first = await releaseTasks({ ...t.s.ctx, writeWaitMs: 0 }, batch);
  assert.deepEqual([first.items[0]!.result, t.stopped], ["unknown", []]);
  await t.s.settle();
  await t.s.dashboard.starts!.idle();
  const retry = () => releaseTasks(t.s.ctx, batch);
  return { first: first.items[0]!, retry };
}

test("a queued batch release warns on its first answer and after a retry of its key, and stops nothing", async () => {
  const t = await unclearStart();
  try {
    const { first, retry } = await queuedBatch(t);
    assert.match(first.agent, /^its agent could not be identified yet.*only if it later gets exactly one.*check Paseo/);
    const again = await retry();
    assert.equal(again.items[0]!.result, "already");
    assert.match(again.items[0]!.agent, /^its agent could not be identified.*may still be at work/);
    assert.equal((await retry()).items[0]!.agent, again.items[0]!.agent);
    assert.deepEqual([t.stopped, agentCreations(t.s.fake).length], [[], 1]);
  } finally {
    t.s.stop();
  }
});

test("a queued batch release stops the one late agent once, after the release landed", async () => {
  const t = await unclearStart();
  try {
    t.lookup.fails = false;
    const { first, retry } = await queuedBatch(t);
    await t.recover();
    assert.match(first.agent, /could not be identified yet/);
    const [agentId] = [...t.s.fake.agents.keys()];
    assert.equal((await retry()).items[0]!.agent, "its agent was identified late and reads as stopped now; its chat stays");
    assert.deepEqual([t.stopped, t.run.agentId, agentCreations(t.s.fake).length], [[agentId], agentId, 1]);
  } finally {
    t.s.stop();
  }
});

/** Two agents of one run seen after recovery, then the card closed by hand with its run left open. */
async function danglingTwins(status: "done" | "canceled") {
  const t = await unclearStart();
  const [first] = [...t.s.fake.agents.values()];
  labelled(t.s.fake, "agent-twin", first!.workspaceId);
  t.lookup.fails = false;
  await t.recover();
  editTask(t.s, (text) => text.replace("status: in_progress\n", `status: ${status}\n`));
  await t.s.sync().sync();
  await t.recover();
  assert.deepEqual([t.run.activity, t.run.attempts[0]!.state, t.run.attempts[0]!.unclear], ["stopped", "failed", undefined]);
  assert.equal(t.hold().class, "dangling");
  assert.match(t.hold().evidence, /may be at work: check Paseo/);
  const warning = new RegExp(`could not be identified: Paseo lists several.*\\(${first!.id}, agent-twin\\).*adopted and stopped none.*check Paseo`);
  return { ...t, warning };
}

test("releasing a done or canceled card with an open run after duplicate matches still warns, singly and in a batch", async () => {
  for (const status of ["done", "canceled"] as const) {
    const single = await danglingTwins(status);
    try {
      const released = await releaseTask(single.s.ctx, { task: "TST-FX001", to: status });
      assert.equal(released.ok, true, released.error);
      assert.match(released.agent, single.warning);
      assert.deepEqual([single.stopped, single.run.agentId], [[], undefined]);
    } finally {
      single.s.stop();
    }

    const batched = await danglingTwins(status);
    try {
      const items = [{ task: "TST-FX001", to: status, revision: batched.hold().revision }];
      assert.match(readHolds(batched.s.ctx, { items }).agents, /1 start may have made an agent/);
      const answer = await releaseTasks(batched.s.ctx, { key: "k-dangling", items });
      assert.equal(answer.ok, true, answer.error);
      assert.match(answer.items[0]!.agent, batched.warning);
      assert.equal((await releaseTasks(batched.s.ctx, { key: "k-dangling", items })).items[0]!.agent, answer.items[0]!.agent);
      assert.deepEqual([batched.stopped, batched.run.agentId], [[], undefined]);
    } finally {
      batched.s.stop();
    }
  }
});

test("a dropped start that found no agent keeps warning; one Paseo refused does not", async () => {
  for (const refused of [false, true]) {
    const held = gate();
    const fake = new FakePaseo(refused ? { beforeAgentCreate: held.wait, agentError: "provider unavailable" } : { beforeAgentAnswer: held.wait, failAfterCreate: { agent: 1 } });
    const t = unclear(fake);
    t.paseo.hidden = true;
    const run = t.runner.launch(INPUT);
    await held.reached;
    t.answer.holds = false;
    held.open();
    await t.runner.idle();
    assert.deepEqual([run.activity, run.attempts[0]!.state, t.stopped], ["stopped", "failed", []]);
    assert.equal(mayHaveAgent(run), !refused);
    assert.equal(mayHaveAgent(t.restart().store.runs.get("r1")), !refused, "kept over a reload");
  }
});

test("a run dropped before the marker existed still warns and names its agents", async () => {
  const fake = lostAnswer();
  const t = unclear(fake);
  t.paseo.listFails = true;
  const run = t.runner.launch(INPUT);
  await t.runner.idle();
  const attempt = run.attempts[0]!;
  delete attempt.unclear;
  attempt.state = "failed";
  attempt.error = "The task is no longer held by this run (released or changed meanwhile); nothing more was started. Paseo lists agents of this run (agent-1, agent-twin); stop them there.";
  t.store.setActivity(run, "stopped", run.activityAt, { error: attempt.error });
  const stored = t.restart().store.runs.get("r1")!;
  assert.equal(mayHaveAgent(stored), true);
  assert.match(unidentifiedAgent(stored), /lists several for this run \(agent-1, agent-twin\)/);
});

test("a retry of the batch says a late agent's stop as the run records it", async () => {
  for (const [state, expected] of [
    ["unknown", /^its agent could not be stopped: check its chat\. offline$/],
    // Confirmed since: the error the failed attempt left on the run no longer counts.
    ["confirmed", /^its agent was identified late and reads as stopped now/],
  ] as const) {
    const t = await unclearStart();
    try {
      t.lookup.fails = false;
      const { retry } = await queuedBatch(t);
      await t.recover();
      t.run.error = "The task is no longer held by this run, and its agent could not be stopped: offline";
      t.run.stop = { at: "2026-10-26T09:00:00Z", state, why: "offline" };
      assert.match((await retry()).items[0]!.agent, expected, state);
    } finally {
      t.s.stop();
    }
  }
});

test("a queued batch item the plan then refuses keeps warning, without promising a late stop", async () => {
  const t = await unclearStart();
  try {
    const batch = { key: "k-refused", items: [{ task: "TST-FX001", to: "todo" as const, revision: t.hold().revision }] };
    await releaseTasks({ ...t.s.ctx, writeWaitMs: 0 }, batch);
    await t.s.settle();
    const store = t.s.dashboard.holdReleases!;
    // As if the card had moved before the queued release reached the plan.
    store.get("k-refused")!.items[0]!.run_id = "r-other";
    const again = (await releaseTasks(t.s.ctx, batch)).items[0]!;
    assert.equal(again.result, "refused");
    assert.equal(again.agent, unidentifiedAgent(undefined));
  } finally {
    t.s.stop();
  }
});

test("a late agent whose stop fails is said on the retries of an applied release, and stopped once", async () => {
  const t = await unclearStart({ stopError: "offline" });
  try {
    t.lookup.fails = false;
    const { retry } = await queuedBatch(t);
    await t.recover();
    const [agentId] = [...t.s.fake.agents.keys()];
    const again = (await retry()).items[0]!;
    assert.deepEqual([again.result, again.agent], ["already", "its agent could not be stopped: offline"]);
    assert.equal((await retry()).items[0]!.agent, again.agent);
    assert.deepEqual([t.stopped, t.run.stop?.state, t.run.activity], [[agentId], "failed", "working"]);
  } finally {
    t.s.stop();
  }
});
