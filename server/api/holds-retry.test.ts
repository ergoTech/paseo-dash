import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readHolds, releaseTasks } from "./holds.ts";
import { setup } from "./testing.ts";
import { startTask } from "./writes.ts";

/**
 * A retry of a release_tasks key whose release is still not applied (queued, or refused): its agent
 * line says what holds now of the run the item named, not what the first answer said.
 */

const PROFILE = { id: "p1", name: "Review", provider: "claude", model: "claude-haiku-5-5", modeId: "default" };
const FILE = "TST-FX001-fix-flaky-login-test.md";
const KEY = "k-retry-1";

type Setup = Awaited<ReturnType<typeof setup>>;

/** A dashboard start whose answer was lost while the run-label lookup is down, and switches over it. */
async function unclearStart() {
  const stopped: string[] = [];
  const s = await setup({ profiles: [PROFILE], failAfterCreate: { agent: 1 } }, { stopAgent: async (id: string) => (stopped.push(id), { ok: true, error: "" }) });
  const api = s.dashboard.paseo!;
  const list = api.agents.list.bind(api.agents);
  const lookup = { fails: true };
  api.agents.list = (async (input: { filter?: { labels?: Record<string, string> } }) => {
    if (lookup.fails && input?.filter?.labels?.["dashboard.run"]) throw new Error("connection lost");
    return list(input as never);
  }) as typeof api.agents.list;
  const started = await startTask(s.ctx, { task: "TST-FX001", profile: "Review" });
  assert.equal(started.ok, true, started.error);
  const run = s.dashboard.runs!.runs.get(s.task("TST-FX001")!.run_id!)!;
  await s.dashboard.starts!.idle();
  await s.settle();
  const recover = async () => {
    s.dashboard.starts!.recover();
    await s.dashboard.starts!.idle();
  };
  const [first] = [...s.fake.agents.values()];
  /** A second agent under the run's label, as a hand or a fault would leave it. */
  const twin = () => s.fake.agents.set("agent-twin", { ...first!, id: "agent-twin", archivedAt: null });
  // The hold's revision is read with the first release, as the person read it then; a retry repeats it.
  let revision = "";
  const release = async () => {
    revision ||= readHolds(s.ctx, {}).holds.find((h) => h.id === "TST-FX001")!.revision;
    const answer = await releaseTasks(s.ctx, { key: KEY, items: [{ task: "TST-FX001", to: "todo", revision }] });
    assert.equal(answer.error.includes("another batch"), false, answer.error);
    return answer.items[0]!;
  };
  return { s, run, lookup, recover, stopped, agentId: first!.id, twin, release };
}

/** The plan keeps the release queued: nothing is applied and no outcome comes. Returns the undo. */
function queueWrites(s: Setup, meanwhile: () => void = () => {}): () => void {
  const sync = s.sync();
  const record = sync.record;
  sync.record = () => {
    meanwhile();
    return { outcomes: Promise.resolve(new Map()), forget: () => undefined };
  };
  return () => void (sync.record = record);
}

/** The task's file as another machine of this person pushed it. */
async function edit(s: Setup, change: (text: string) => string): Promise<void> {
  s.f.external("ergo", (root) => {
    const path = join(root, "tasks", FILE);
    writeFileSync(path, change(readFileSync(path, "utf8")));
  });
  await s.settle();
}

/** A newer run holds the task, with its own record on this Mac. */
async function succeed(t: Awaited<ReturnType<typeof unclearStart>>, agentId: string | undefined) {
  t.s.dashboard.runs!.put({ ...structuredClone(t.run), run_id: "r-newer", agentId, attempts: [{ ...structuredClone(t.run.attempts[0]!), state: agentId ? "done" : "agent" }] });
  await edit(t.s, (text) => text.replace(/^run_id: .*$/m, "run_id: r-newer"));
  assert.equal(t.s.task("TST-FX001")!.run_id, "r-newer");
}

const KNOWN_QUEUED = "its agent is identified on this Mac now; this release is not applied yet, so it has stopped none";
const KNOWN_REFUSED = "its agent is identified on this Mac now; this release was refused, so it has stopped none";
/** What no answer about an unapplied release may say of an agent that is, or may be, the holder's. */
const STOP_ADVICE = /stop them there|later gets|asks it to stop/;

test("a queued release whose agent is identified meanwhile stops warning, then stays so when refused", async () => {
  const t = await unclearStart();
  try {
    queueWrites(t.s);
    const first = await t.release();
    assert.equal(first.result, "unknown");
    assert.match(first.agent, /^its agent could not be identified yet/);
    t.lookup.fails = false;
    await t.recover();
    assert.equal(t.run.agentId, t.agentId);
    const again = await t.release();
    assert.deepEqual([again.result, again.agent], ["unknown", KNOWN_QUEUED]);
    await edit(t.s, (text) => text.replace("status: in_progress\n", "status: review\n"));
    const refused = await t.release();
    assert.deepEqual([refused.result, refused.agent], ["refused", KNOWN_REFUSED]);
    assert.equal((await t.release()).agent, KNOWN_REFUSED);
    assert.deepEqual(t.stopped, []);
  } finally {
    t.s.stop();
  }
});

test("a refused item speaks of the run it named, never of the run that succeeded it", async () => {
  for (const identified of [true, false]) {
    const t = await unclearStart();
    try {
      queueWrites(t.s);
      await t.release();
      if (identified) {
        t.lookup.fails = false;
        await t.recover();
      }
      // The successor is the opposite of the original: its state must not show.
      await succeed(t, identified ? undefined : "agent-successor");
      const refused = await t.release();
      assert.equal(refused.result, "refused");
      if (identified) assert.equal(refused.agent, KNOWN_REFUSED);
      else assert.match(refused.agent, /^its agent could not be identified.*refused.*before stopping any/);
      assert.doesNotMatch(refused.agent, STOP_ADVICE);
      assert.deepEqual(t.stopped, []);
    } finally {
      t.s.stop();
    }
  }
});

test("a continued unknown keeps the warning; its refusal on a held task neither promises nor asks a stop", async () => {
  const t = await unclearStart();
  try {
    queueWrites(t.s);
    const first = await t.release();
    assert.equal((await t.release()).agent, first.agent);
    // As the older refusal case has it: the checkpoint names a run this Mac has no record of.
    t.s.dashboard.holdReleases!.get(KEY)!.items[0]!.run_id = "r-other";
    const refused = await t.release();
    assert.equal(refused.result, "refused");
    assert.match(refused.agent, /^its agent could not be identified; this release was refused.*may be at work.*check Paseo.*before stopping any$/);
    assert.doesNotMatch(refused.agent, STOP_ADVICE);
    assert.equal((await t.release()).agent, refused.agent);
    assert.deepEqual(t.stopped, []);
  } finally {
    t.s.stop();
  }
});

test("duplicates named once stay named after a failed read: queued, refused and applied", async () => {
  for (const end of ["refused", "applied"] as const) {
    const t = await unclearStart();
    try {
      t.twin();
      t.lookup.fails = false;
      await t.recover();
      const ids = `(${t.agentId}, agent-twin)`;
      const undo = queueWrites(t.s);
      assert.ok((await t.release()).agent.includes(ids));
      t.lookup.fails = true;
      await t.recover();
      assert.ok(!t.run.error!.includes("agent-twin"), "the failed read forgot them");
      const again = await t.release();
      assert.equal(again.result, "unknown");
      assert.ok(again.agent.includes(ids), again.agent);
      if (end === "refused") await edit(t.s, (text) => text.replace("status: in_progress\n", "status: review\n"));
      else undo();
      const last = await t.release();
      assert.equal(last.result, end);
      assert.ok(last.agent.includes(ids), last.agent);
      if (end === "refused") assert.doesNotMatch(last.agent, STOP_ADVICE);
      assert.deepEqual([t.stopped, t.run.agentId], [[], undefined]);
    } finally {
      t.s.stop();
    }
  }
});

test("duplicates known when the batch was read are named though a read fails while it is written", async () => {
  const t = await unclearStart();
  try {
    t.twin();
    t.lookup.fails = false;
    await t.recover();
    queueWrites(t.s, () => void (t.run.error = "Paseo could not list its agents: connection lost"));
    const first = await t.release();
    assert.ok(first.agent.includes(`(${t.agentId}, agent-twin)`), first.agent);
  } finally {
    t.s.stop();
  }
});

test("a continued unknown that then lands stops the late agent exactly once", async () => {
  const t = await unclearStart();
  try {
    const undo = queueWrites(t.s);
    await t.release();
    await t.release();
    t.lookup.fails = false;
    await t.recover();
    assert.equal((await t.release()).agent, KNOWN_QUEUED);
    assert.deepEqual(t.stopped, []);
    undo();
    const applied = await t.release();
    assert.deepEqual([applied.result, applied.agent], ["applied", "its agent on this Mac is stopped; its chat stays"]);
    assert.equal((await t.release()).result, "already");
    assert.deepEqual(t.stopped, [t.agentId]);
  } finally {
    t.s.stop();
  }
});
