import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setup } from "../api/testing.ts";
import { startTask } from "../api/writes.ts";
import { readHealth } from "../health.ts";
import { PARENT_AGENT_LABEL } from "../wait.ts";
import { failureClass } from "./classes.ts";
import { MAX_ATTEMPTS, Recovery, type RecoveryEntry } from "./recovery.ts";

const CONNECTION = "API Error: Connection lost mid-response. The response above may be incomplete.";
const LIMIT = "You've hit your 5-hour limit · resets 11:30am (UTC)";
const MIN = 60_000;

/** TST-TASK1 started here, its agent idle; the clock is the test's. */
async function started() {
  const s = await setup({ profiles: [{ id: "p1", name: "Review", provider: "claude", model: "claude-haiku-5-5", modeId: "default" }] });
  let now = Date.parse("2026-10-26T10:00:00Z");
  const result = await startTask(s.ctx, { task: "TST-TASK1" });
  assert.equal(result.ok, true, result.error);
  await s.dashboard.starts!.idle();
  const run = s.dashboard.runs!.byTask("TST-TASK1")!;
  const agent = s.fake.agents.get(run.agentId!)!;
  agent.status = "idle";
  s.dashboard.autopilot!.now = () => new Date(now);
  let recovery = s.dashboard.recovery!;
  recovery.now = () => new Date(now);
  const path = join(s.dashboard.dataDir, "recovery.json");
  return {
    ...s,
    run,
    agent,
    path,
    get recovery() {
      return recovery;
    },
    pass: () => recovery.pass(),
    advance: (ms: number) => void (now += ms),
    at: () => new Date(now).toISOString(),
    fail: (error = CONNECTION) => s.dashboard.runs!.setActivity(run, "failed", new Date(now).toISOString(), { error }),
    work: () => s.dashboard.runs!.setActivity(run, "working", new Date(now).toISOString()),
    entry: (): RecoveryEntry | undefined => recovery.entry(run.run_id),
    restart() {
      recovery = new Recovery(s.dashboard, path);
      recovery.now = () => new Date(now);
      s.dashboard.recovery = recovery;
    },
    health: () => readHealth(s.ctx, { task: "TST-TASK1" }, now, "ergo-mbp").run!,
  };
}

test("only the failures seen for real are transient ones", () => {
  assert.equal(failureClass(LIMIT), "usage_limit");
  assert.equal(failureClass("You've hit your weekly limit · resets 3pm (Europe/Warsaw)"), "usage_limit");
  assert.equal(failureClass("API Error: Your computer went to sleep mid-response. The response above may be incomplete."), "connection");
  assert.equal(failureClass("API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)"), "connection");
  assert.equal(failureClass("Failed to authenticate: OAuth session expired and could not be refreshed"), undefined);
  assert.equal(failureClass("Claude Code can't use your Claude subscription, usually because a payment is past due"), undefined);
  assert.equal(failureClass("tests failed: connection refused"), undefined);
  assert.equal(failureClass(undefined), undefined);
});

test("off by default: a transient failure is neither recorded, shown nor retried", async () => {
  const s = await started();
  try {
    assert.equal(s.recovery.mode, "off");
    s.fail();
    s.advance(60 * MIN);
    await s.pass();
    assert.equal(s.entry(), undefined);
    assert.equal(s.fake.sent.length, 0);
    assert.equal(s.health().retry, false);
    assert.equal(s.health().retryNote, "");
  } finally {
    s.stop();
  }
});

test("propose shows the retry and sends nothing, also once it is due", async () => {
  const s = await started();
  try {
    s.recovery.setMode("propose");
    s.fail();
    await s.pass();
    assert.match(s.health().retryNote, /Proposed retry, nothing is sent: .*attempt 1 of 3/);
    assert.equal(s.health().retry, true);
    s.advance(10 * MIN);
    await s.pass();
    await s.pass();
    assert.equal(s.fake.sent.length, 0);
    assert.equal(s.entry()!.attempts, 0);
  } finally {
    s.stop();
  }
});

test("continue sends one message to the same chat when due; duplicate events and passes send no second one", async () => {
  const s = await started();
  try {
    s.recovery.setMode("continue");
    s.fail();
    await s.pass();
    const due = s.entry()!.due;
    assert.equal(Date.parse(due) - Date.parse(s.run.activityAt), 2 * MIN);
    assert.equal(s.fake.sent.length, 0, "not before it is due");
    s.advance(MIN);
    s.fail();
    await s.pass();
    assert.equal(s.entry()!.due, due, "a second event of the failure moves nothing");
    s.advance(MIN);
    const agents = s.fake.agents.size;
    await Promise.all([s.pass(), s.pass()]);
    await s.pass();
    assert.equal(s.fake.sent.length, 1);
    assert.equal(s.fake.sent[0]!.agentId, s.run.agentId);
    assert.match(s.fake.sent[0]!.text, /Continue the task from where you stopped.*retry 1 of 3/);
    assert.equal((s.fake.sent[0]!.options as { activeTurnBehavior: string }).activeTurnBehavior, "queue");
    assert.equal(s.fake.agents.size, agents, "no agent is created");
    assert.equal(s.entry()!.state, "idle");
  } finally {
    s.stop();
  }
});

test("the same failure reported again after its retry was sent, with no turn in between, sends no second one", async () => {
  const s = await started();
  try {
    s.recovery.setMode("continue");
    s.fail();
    await s.pass();
    s.advance(2 * MIN);
    await s.pass();
    s.advance(MIN);
    s.fail();
    await s.pass();
    s.restart();
    s.advance(60 * MIN);
    await s.pass();
    assert.equal(s.fake.sent.length, 1);
    assert.equal(s.entry()!.attempts, 1);
  } finally {
    s.stop();
  }
});

test(`a run gets ${MAX_ATTEMPTS} retries, each later than the last, then goes back to the owner`, async () => {
  const s = await started();
  try {
    s.recovery.setMode("continue");
    const waits = [];
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      s.work();
      s.advance(MIN);
      s.fail();
      await s.pass();
      waits.push((Date.parse(s.entry()!.due) - Date.parse(s.at())) / MIN);
      s.advance(Date.parse(s.entry()!.due) - Date.parse(s.at()));
      await s.pass();
    }
    assert.deepEqual(waits, [2, 10, 30]);
    assert.equal(s.fake.sent.length, MAX_ATTEMPTS);
    s.work();
    s.advance(MIN);
    s.fail();
    await s.pass();
    assert.equal(s.entry()!.state, "owner");
    assert.match(s.health().retryNote, /it is yours: 3 retries did not get through/);
    s.advance(600 * MIN);
    await s.pass();
    assert.equal(s.fake.sent.length, MAX_ATTEMPTS);
  } finally {
    s.stop();
  }
});

test("a restart keeps the attempt count and due time; a send cut by it is never repeated", async () => {
  const s = await started();
  try {
    s.recovery.setMode("continue");
    s.fail();
    await s.pass();
    const before = s.entry()!;
    s.restart();
    assert.deepEqual(s.entry(), before);
    const file = JSON.parse(readFileSync(s.path, "utf8"));
    file.entries[0].state = "sending";
    file.entries[0].attempts = 1;
    writeFileSync(s.path, JSON.stringify(file));
    s.restart();
    s.advance(60 * MIN);
    await s.pass();
    assert.equal(s.entry()!.state, "owner");
    assert.match(s.entry()!.why, /may or may not have arrived/);
    assert.equal(s.fake.sent.length, 0);
  } finally {
    s.stop();
  }
});

test("a send with no clear answer is not repeated", async () => {
  const s = await started();
  try {
    s.recovery.setMode("continue");
    s.fake.sendError = "timed out";
    s.fail();
    await s.pass();
    s.advance(2 * MIN);
    await s.pass();
    assert.equal(s.entry()!.state, "owner");
    assert.equal(s.entry()!.attempts, 1);
    s.fake.sendError = "";
    s.advance(60 * MIN);
    await s.pass();
    assert.equal(s.fake.sent.length, 0);
  } finally {
    s.stop();
  }
});

test("a usage limit is retried after the provider's reset, not before; a reset too far off is the owner's", async () => {
  const s = await started();
  try {
    s.recovery.setMode("continue");
    s.fail(LIMIT);
    await s.pass();
    assert.equal(s.entry()!.due, "2026-10-26T11:31:00.000Z");
    s.advance(80 * MIN);
    await s.pass();
    assert.equal(s.fake.sent.length, 0);
    s.advance(12 * MIN);
    await s.pass();
    assert.equal(s.fake.sent.length, 1);
    s.work();
    s.advance(MIN);
    // The next 10am is almost a day after this failure at 11:33.
    s.fail("You've hit your weekly limit · resets 10am (UTC)");
    await s.pass();
    assert.equal(s.entry()!.state, "owner");
    assert.match(s.entry()!.why, /more than 6 h/);
    assert.equal(s.fake.sent.length, 1);
  } finally {
    s.stop();
  }
});

test("a canceled retry stays canceled, also for a later failure and after a restart", async () => {
  const s = await started();
  try {
    s.recovery.setMode("continue");
    s.fail();
    await s.pass();
    assert.equal(s.recovery.cancel(s.run.run_id), true);
    s.restart();
    s.work();
    s.advance(MIN);
    s.fail();
    s.advance(60 * MIN);
    await s.pass();
    assert.equal(s.entry()!.state, "canceled");
    assert.equal(s.fake.sent.length, 0);
  } finally {
    s.stop();
  }
});

test("turning it off sends nothing and shows nothing; the attempts stay counted", async () => {
  const s = await started();
  try {
    s.recovery.setMode("continue");
    s.fail();
    await s.pass();
    s.advance(2 * MIN);
    await s.pass();
    s.recovery.setMode("off");
    s.work();
    s.advance(MIN);
    s.fail();
    s.advance(60 * MIN);
    await s.pass();
    assert.equal(s.fake.sent.length, 1);
    assert.equal(s.health().retryNote, "");
    assert.equal(s.entry()!.attempts, 1);
  } finally {
    s.stop();
  }
});

test("turning it on does not act on a failure from long ago", async () => {
  const s = await started();
  try {
    s.fail();
    s.advance(24 * 60 * MIN);
    s.recovery.setMode("continue");
    await s.pass();
    assert.equal(s.entry()!.state, "owner");
    assert.equal(s.fake.sent.length, 0);
  } finally {
    s.stop();
  }
});

test("a cancel while the retry is being sent stays", async () => {
  const s = await started();
  try {
    s.recovery.setMode("continue");
    s.fail();
    await s.pass();
    s.advance(2 * MIN);
    const api = s.dashboard.paseo!;
    const ref = api.agents.ref.bind(api.agents);
    let canceled = false;
    api.agents.ref = ((id: string) => {
      const handle = ref(id);
      return { ...handle, send: async (text: string) => ((canceled = s.recovery.cancel(s.run.run_id)), handle.send(text)) };
    }) as typeof api.agents.ref;
    await s.pass();
    assert.equal(canceled, true);
    assert.equal(s.fake.sent.length, 1);
    assert.equal(s.entry()!.state, "canceled");
  } finally {
    s.stop();
  }
});

test("between a sent retry and the next failure it can still be canceled", async () => {
  const s = await started();
  try {
    s.recovery.setMode("continue");
    s.fail();
    await s.pass();
    s.advance(2 * MIN);
    await s.pass();
    s.work();
    assert.equal(s.health().retry, true);
    assert.equal(s.recovery.cancel(s.run.run_id), true);
  } finally {
    s.stop();
  }
});

test("a new turn drops the pending retry; its failure is scheduled anew, after its own wait", async () => {
  const s = await started();
  try {
    s.recovery.setMode("continue");
    s.fail();
    await s.pass();
    s.advance(MIN);
    s.work();
    s.advance(10 * MIN);
    s.fail();
    await s.pass();
    assert.equal(Date.parse(s.entry()!.due) - Date.parse(s.at()), 2 * MIN);
    assert.equal(s.fake.sent.length, 0);
  } finally {
    s.stop();
  }
});

test("proposing never ends a run's eligibility", async () => {
  const s = await started();
  try {
    s.recovery.setMode("propose");
    s.agent.lastUserMessageAt = "2026-10-26T10:00:30Z";
    s.fail();
    await s.pass();
    s.advance(2 * MIN);
    await s.pass();
    s.advance(7 * 60 * MIN);
    await s.pass();
    assert.equal(s.entry()!.state, "pending");
    assert.match(s.health().retryNote, /would not be sent/);
  } finally {
    s.stop();
  }
});

test("a limit a proposal could not schedule does not cost the run its later retries", async () => {
  const s = await started();
  try {
    s.recovery.setMode("propose");
    s.fail("You've hit your weekly limit · resets 9am (UTC)");
    await s.pass();
    assert.equal(s.entry()!.state, "owner");
    s.recovery.setMode("continue");
    s.work();
    s.advance(MIN);
    s.fail();
    await s.pass();
    s.advance(2 * MIN);
    await s.pass();
    assert.equal(s.fake.sent.length, 1);
  } finally {
    s.stop();
  }
});

test("an agent unchanged for hours is not retried, however late its failure was noticed", async () => {
  const s = await started();
  try {
    s.recovery.setMode("continue");
    s.agent.updatedAt = "2026-10-25T10:00:00Z";
    s.fail();
    await s.pass();
    s.advance(2 * MIN);
    await s.pass();
    assert.match(s.entry()!.why, /not changed for more than 6 h/);
    assert.equal(s.fake.sent.length, 0);
  } finally {
    s.stop();
  }
});

test("a sub-agent at work under an idle sub-agent holds the retry", async () => {
  const s = await started();
  try {
    s.recovery.setMode("continue");
    const child = (id: string, parent: string, status: string) => s.fake.agents.set(id, { ...s.agent, id, status, labels: { [PARENT_AGENT_LABEL]: parent } });
    child("child", s.run.agentId!, "idle");
    child("grandchild", "child", "running");
    s.fail();
    await s.pass();
    s.advance(2 * MIN);
    await s.pass();
    assert.match(s.entry()!.why, /sub-agent/);
    assert.equal(s.fake.sent.length, 0);
  } finally {
    s.stop();
  }
});

type Started = Awaited<ReturnType<typeof started>>;

/** Edits the task's file on origin, as another machine does. */
function elsewhere(s: Started, edit: (text: string) => string): void {
  s.f.external("anna", (root) => {
    const file = join(root, "tasks", readdirSync(join(root, "tasks")).find((name) => name.startsWith("TST-TASK1"))!);
    writeFileSync(file, edit(readFileSync(file, "utf8")));
  });
}

const EXCLUDED: [string, (s: Started) => void | Promise<void>, RegExp][] = [
  ["uncertain creation", (s) => void (s.run.attempts.at(-1)!.unclear = "no answer"), /not certain which agent/],
  ["no recorded agent id", (s) => void (s.run.attempts.at(-1)!.state = "agent"), /not certain which agent/],
  ["a permission or question for the user", (s) => void s.agent.pendingPermissions.push({ kind: "question" }), /asks you/],
  ["the user wrote to the chat after the failure", (s) => void (s.agent.lastUserMessageAt = "2026-10-26T10:00:30Z"), /wrote to its chat/],
  ["the agent at work", (s) => void (s.agent.status = "running"), /agent is running/],
  ["an archived agent", (s) => void (s.agent.archivedAt = s.at()), /archived or gone/],
  ["an agent elsewhere", (s) => void (s.agent.workspaceId = "wks_other"), /not in the run's workspace/],
  ["a stopped run", (s) => void (s.run.stop = { at: s.at(), state: "sent" }), /stopped/],
  ["an agent that waits for the user", (s) => void (s.run.waitingOn = { kind: "user", at: s.at() }), /waits for you/],
  ["a consult run", (s) => void (s.run.pilot = { consult: "manual", provider: "claude", model: "claude-sonnet-5-6", effort: "high" }), /consult run/],
  ["a run started before its instructions were recorded", (s) => void delete s.run.instructions, /not recorded/],
  [
    "an active child",
    (s) => void s.fake.agents.set("child", { ...s.agent, id: "child", status: "running", labels: { [PARENT_AGENT_LABEL]: s.run.agentId! } }),
    /sub-agent/,
  ],
  ["a paused line", (s) => void (s.dashboard.autopilot!.set({ space: "TST", project: "core", on: true }), ((s.dashboard.autopilot as never as { file: { projects: { paused?: string }[] } }).file.projects[0]!.paused = "paused: by hand")), /paused/],
  [
    "a paused managed queue",
    (s) => void (s.dashboard.queue!.store.state = () => ({ revision: 1, paused: "", projects: [{ space: "TST", project: "core", paused: "paused by you" }] }) as never),
    /managed queue of its project is paused/,
  ],
  ["a task its agent reported blocked", (s) => elsewhere(s, (text) => text.replace("type: task\n", "type: task\nprogress_note: 'blocked: needs a decision'\n")), /reported the task blocked/],
  ["an archived workspace", (s) => void (s.run.workspaceArchivedAt = s.at()), /workspace archived/],
  ["no quota known under a usage floor", (s) => void s.dashboard.autopilot!.setFloor(20), /usage limit left/],
  ["a manual-only task", (s) => elsewhere(s, (text) => text.replace("type: task\n", "type: task\nmanual_only: true\n")), /manual/i],
  ["changed instructions", (s) => elsewhere(s, (text) => text.replace("## Acceptance", "And one more thing.\n\n## Acceptance")), /instructions changed/],
  ["a run taken by another machine", (s) => elsewhere(s, (text) => text.replace(/run_id: .*/, "run_id: r-other")), /does not say that this run holds/],
  ["a canceled task", (s) => elsewhere(s, (text) => text.replace("status: in_progress", "status: canceled")), /does not say that this run holds|is canceled/],
  ["a plan that cannot be fetched", (s) => renameSync(s.f.remote, `${s.f.remote}.away`), /could not be fetched/],
];

for (const [name, arrange, why] of EXCLUDED) {
  test(`no retry: ${name}`, async () => {
    const s = await started();
    try {
      s.recovery.setMode("continue");
      s.fail();
      await s.pass();
      await arrange(s);
      s.advance(2 * MIN);
      await s.pass();
      assert.equal(s.fake.sent.length, 0);
      const entry = s.entry()!;
      assert.equal(entry.attempts, 0);
      assert.match(entry.why, why);
    } finally {
      s.stop();
    }
  });
}

test("no retry: silence alone, and a failure that is not transient", async () => {
  const s = await started();
  try {
    s.recovery.setMode("continue");
    s.work();
    s.advance(24 * 60 * MIN);
    await s.pass();
    assert.equal(s.entry(), undefined);
    s.fail("Failed to authenticate: OAuth session expired and could not be refreshed");
    s.advance(60 * MIN);
    await s.pass();
    assert.equal(s.entry(), undefined);
    assert.equal(s.fake.sent.length, 0);
  } finally {
    s.stop();
  }
});

test("a retry held for too long goes back to the owner", async () => {
  const s = await started();
  try {
    s.recovery.setMode("continue");
    s.agent.status = "running";
    s.fail();
    await s.pass();
    s.advance(2 * MIN);
    await s.pass();
    assert.equal(s.entry()!.state, "pending");
    s.advance(7 * 60 * MIN);
    await s.pass();
    assert.equal(s.entry()!.state, "owner");
    assert.match(s.entry()!.why, /more than 6 h since the failure/);
  } finally {
    s.stop();
  }
});
