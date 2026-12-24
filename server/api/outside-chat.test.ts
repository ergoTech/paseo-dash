import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nextTask, readAutopilot, setAutopilot } from "../queue.ts";
import type { FakeAgent } from "../runner/testing.ts";
import { settled } from "../runner/testing.ts";
import { planStart, startCheck, uiStartCheck } from "./reads.ts";
import { startCandidates } from "./candidates.ts";
import { startPlan, startSet } from "./start-set.ts";
import { ForgeCli } from "../tracker/forge.ts";
import { projectCheckout, setup } from "./testing.ts";
import { releaseTask, startTask } from "./writes.ts";

/**
 * A chat of this Mac's Paseo that the dashboard did not start works on a card (JOBBY-8DE2P): the card
 * is no candidate, and no start (start_task, start_tasks, Start next, the autopilot) takes it, until the
 * chat is archived. The plan's claim stays the last barrier between Macs. Names here are made up; the
 * fixture's TST-TASK1 is ready in core (testing.ts).
 */

const PROFILE = { id: "p1", name: "Review", provider: "claude", model: "claude-haiku-5-5", modeId: "default" };

/** A forge with no PR/MR at all, answering as `gh pr list` does. */
const noPrs = () => new ForgeCli(async () => ({ code: 0, stdout: "[]" }));

type S = Awaited<ReturnType<typeof setup>>;

/** A chat a person opened in Paseo: no `dashboard` label, no run of this Mac. */
function chat(s: S, id: string, extra: Partial<FakeAgent> = {}): FakeAgent {
  const agent: FakeAgent = {
    id,
    workspaceId: `ws-${id}`,
    request: {},
    labels: {},
    timeline: [],
    history: [],
    status: "idle",
    pendingPermissions: [],
    lastError: null,
    archivedAt: null,
    title: "hub: finish tst-task1 today",
    ...extra,
  };
  s.fake.agents.set(id, agent);
  s.dashboard.outsideChats.invalidate();
  return agent;
}

const row = async (s: S, id: string) => (await startCandidates(s.ctx, { limit: 50 })).tasks.find((t) => t.id === id);

test("an open chat outside the dashboard that names the card holds it back: not a candidate, with the chat named", async () => {
  const s = await setup({ profiles: [PROFILE] });
  try {
    assert.equal((await row(s, "TST-TASK1"))?.group, "agent");
    chat(s, "ext-1");
    const held = await row(s, "TST-TASK1");
    assert.equal(held?.group, "outside_chat");
    assert.match(held?.reason ?? "", /chat «hub: finish tst-task1 today» \(idle; the task is named by its title\) \[chat ext-1\] works on it outside the dashboard/);
    assert.match(held?.next ?? "", /continue in that chat, or archive it/);
    assert.equal(held?.start_with, "", "nothing to start with");
    const all = await startCandidates(s.ctx, { limit: 50 });
    assert.equal(all.counts.outside_chat, 1);
    assert.equal(all.tasks.find((t) => t.id === "TST-TASK2")?.group, "agent", "another card is not touched");
    assert.deepEqual((await startCandidates(s.ctx, { group: "outside_chat", limit: 5 })).tasks.map((t) => t.id), ["TST-TASK1"]);
  } finally {
    s.stop();
  }
});

test("the workspace's name and the branch name the card too; case and the branch slug do not matter", async () => {
  const s = await setup({ profiles: [PROFILE] });
  try {
    chat(s, "ws-named", { title: "untitled", project: { projectKey: "k", workspaceName: "TST-TASK1 one", checkout: { currentBranch: "main" } } });
    assert.match((await row(s, "TST-TASK1"))?.reason ?? "", /named by its workspace «TST-TASK1 one»/);
    s.fake.agents.delete("ws-named");
    chat(s, "branch-named", { title: "untitled", project: { projectKey: "k", workspaceName: "w", checkout: { currentBranch: "task/tst-task1-one" } } });
    assert.match((await row(s, "TST-TASK1"))?.reason ?? "", /named by its branch task\/tst-task1-one/);
    s.fake.agents.delete("branch-named");
    chat(s, "longer", { title: "TST-TASK12 and tst-task1x" });
    assert.equal((await row(s, "TST-TASK1"))?.group, "agent", "a longer id is another card");
  } finally {
    s.stop();
  }
});

test("start_check, start_task, start_tasks, Start next and the autopilot refuse it, and nothing is claimed", async () => {
  const s = await setup({ profiles: [PROFILE] });
  try {
    chat(s, "ext-1");
    const facts = await startCheck(s.ctx, { task: "TST-TASK1" });
    assert.equal(facts.decision, "refused");
    assert.match(facts.error, /«one» \(TST-TASK1\): chat «hub: finish tst-task1 today».*\[chat ext-1\] works on it outside the dashboard/);
    assert.match(facts.error, /Continue in that chat, or archive it/);

    const started = await startTask(s.ctx, { task: "TST-TASK1" });
    assert.equal(started.ok, false);
    assert.match(started.error, /outside the dashboard/);
    assert.equal(s.task("TST-TASK1")?.status, "todo");
    assert.equal(s.dashboard.runs!.byTask("TST-TASK1"), undefined, "no run");

    const plan = await startPlan(s.ctx, { tasks: ["TST-TASK1"] });
    assert.deepEqual(plan.tasks.map((t) => [t.id, t.decision]), [["TST-TASK1", "refused"]]);
    assert.match(plan.tasks[0]!.reason, /outside the dashboard/);
    const set = await startSet(s.ctx, { tasks: ["TST-TASK1"] });
    assert.deepEqual(set.started, []);
    assert.deepEqual(set.not_started.map((t) => [t.id, t.decision]), [["TST-TASK1", "refused"]]);
    assert.equal(s.task("TST-TASK1")?.status, "todo");

    const automatic = await planStart(s.ctx, { task: "TST-TASK1" }, { automatic: true });
    assert.ok(!("found" in automatic));
    assert.match(automatic.error, /outside the dashboard/);

    assert.equal(setAutopilot(s.ctx, { space: "TST", task: "TST-TASK1", on: true }).ok, true);
    await s.dashboard.autopilot!.pass(s.ctx);
    const flag = readAutopilot(s.ctx).flags.find((f) => f.task === "TST-TASK1");
    assert.match(flag?.state ?? "", /outside the dashboard/);
    assert.ok(!flag?.paused, "a wait, not a pause: the flag starts it once the chat is archived");
    assert.equal(s.task("TST-TASK1")?.status, "todo");
  } finally {
    s.stop();
  }
});

test("Start next passes over a card a chat works on, and says so", async () => {
  const s = await setup({ profiles: [PROFILE] });
  try {
    const first = (await nextTask(s.ctx, {})).task;
    assert.ok(first, "a task is ready");
    // The listing that call began ends before the chat opens: read(0) would join it otherwise.
    await s.dashboard.outsideChats.read(0);
    chat(s, "ext-1", { title: `fix ${first.toLowerCase()}` });
    await s.dashboard.outsideChats.read(0);
    const next = await nextTask(s.ctx, {});
    assert.notEqual(next.task, first);
    assert.match(next.passed_over, new RegExp(`A chat outside the dashboard works on ${first}`));
    // The ordinary start behind the button refuses it all the same.
    assert.match((await startTask(s.ctx, { task: first })).error, /outside the dashboard/);
  } finally {
    s.stop();
  }
});

test("archiving the chat frees the card: it is a candidate again and starts", async () => {
  const s = await setup({ profiles: [PROFILE] });
  try {
    const agent = chat(s, "ext-1");
    assert.equal((await row(s, "TST-TASK1"))?.group, "outside_chat");
    agent.archivedAt = "2026-12-18T10:00:00Z";
    s.dashboard.outsideChats.invalidate();
    assert.equal((await row(s, "TST-TASK1"))?.group, "agent");
    assert.equal((await startCheck(s.ctx, { task: "TST-TASK1" })).decision, "can_start");
    const started = await startTask(s.ctx, { task: "TST-TASK1" });
    assert.equal(started.ok, true, started.error);
    await settled(() => s.task("TST-TASK1")?.status === "in_progress");
  } finally {
    s.stop();
  }
});

test("the chat of the card's own run is not outside the dashboard", async () => {
  const s = await setup({ profiles: [PROFILE] });
  try {
    const started = await startTask(s.ctx, { task: "TST-TASK1" });
    assert.equal(started.ok, true, started.error);
    const run = s.dashboard.runs!.byTask("TST-TASK1")!;
    await settled(() => Boolean(run.agentId) && run.activity !== "launching");
    s.fake.agents.get(run.agentId!)!.title = "TST-TASK1 · one";
    s.dashboard.outsideChats.invalidate();
    await s.dashboard.outsideChats.read(0);
    assert.deepEqual(s.dashboard.outsideChats.of("TST-TASK1"), []);
    // The same card released: the run's own chat does not hold a restart, the branch rules decide.
    const check = await startCheck(s.ctx, { task: "TST-TASK1" });
    assert.doesNotMatch(check.error, /outside the dashboard/);
  } finally {
    s.stop();
  }
});

test("when Paseo's chats cannot be listed, no start goes on and the candidates say it was not checked", async () => {
  const s = await setup({ profiles: [PROFILE] });
  try {
    const paseo = s.dashboard.paseo as unknown as { agents: { list: () => Promise<never> } };
    const list = paseo.agents.list;
    paseo.agents.list = async () => {
      throw new Error("daemon busy");
    };
    s.dashboard.outsideChats.invalidate();
    const started = await startTask(s.ctx, { task: "TST-TASK1" });
    assert.equal(started.ok, false);
    assert.match(started.error, /Cannot tell whether a chat outside the dashboard already works on «one» \(TST-TASK1\): .*daemon busy/);
    const all = await startCandidates(s.ctx, { limit: 50 });
    assert.match(all.note, /Paseo's chats could not be read \(daemon busy\), so chats outside the dashboard were not checked/);
    assert.equal(all.tasks.find((t) => t.id === "TST-TASK1")?.group, "agent", "nothing is claimed about a card it could not check");
    paseo.agents.list = list;
    s.dashboard.outsideChats.invalidate();
    assert.equal((await startTask(s.ctx, { task: "TST-TASK1" })).ok, true);
  } finally {
    s.stop();
  }
});

test("the claim in the plan stays the last barrier between Macs: this Mac's chat refuses before it, another Mac's claim after it", async () => {
  const s = await setup({ profiles: [PROFILE] });
  try {
    const agent = chat(s, "ext-1");
    assert.match((await startTask(s.ctx, { task: "TST-TASK1" })).error, /outside the dashboard/);
    assert.equal(s.task("TST-TASK1")?.status, "todo", "this Mac's refusal claims nothing");
    // Another Mac has no such chat and claims the card first.
    s.f.external("anna", (root) => {
      const path = join(root, "tasks", "TST-TASK1-one.md");
      const live = "run_id: r-anna2\nrun_by: anna\nrun_host: anna-mbp\nrun_branch: feat/totp-one\nrun_started: 2026-10-26T07:00:00Z\n";
      writeFileSync(path, readFileSync(path, "utf8").replace("status: todo\n", `status: in_progress\n${live}`));
    });
    // This Mac's chat is archived meanwhile: nothing here holds the card, only the claim does.
    agent.archivedAt = "2026-12-18T10:00:00Z";
    s.dashboard.outsideChats.invalidate();
    const lost = await startTask(s.ctx, { task: "TST-TASK1" });
    assert.equal(lost.ok, false);
    assert.match(lost.error, /already started by anna on anna-mbp/);
    assert.equal(s.dashboard.runs!.byTask("TST-TASK1"), undefined);
  } finally {
    s.stop();
  }
});

test("a released run's chat that can be continued, with unmerged commits: start_check, start_task and the dashboard's start offer the chat; a person's explicit choice starts anyway", async () => {
  const s = await setup({ profiles: [PROFILE] }, { forge: noPrs() });
  try {
    const root = projectCheckout();
    s.dashboard.projectRoots.set("prj_core", root);
    const first = await startTask(s.ctx, { task: "TST-FX001", profile: "Review" });
    assert.equal(first.ok, true, first.error);
    const run = s.dashboard.runs!.byTask("TST-FX001")!;
    await settled(() => Boolean(run.agentId) && run.activity !== "launching");
    const agent = s.fake.agents.get(run.agentId!)!;
    agent.status = "idle";
    assert.equal((await releaseTask(s.ctx, { task: "TST-FX001", to: "todo" })).ok, true);
    // The run's work: a commit on its branch that main does not have.
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, stdio: "ignore" });
    git("checkout", "--quiet", "-B", "feat/login");
    git("commit", "--quiet", "--allow-empty", "-m", "work");
    git("checkout", "--quiet", "main");

    const facts = await startCheck(s.ctx, { task: "TST-FX001", profile: "Review" });
    assert.equal(facts.decision, "refused");
    assert.match(facts.error, new RegExp(`previous run's chat \\(${run.agentId}\\) can still be continued, and feat/login has 1 commit no trunk has`));
    const shown = await uiStartCheck(s.ctx, { task: "TST-FX001", profile: "Review", anyway: false });
    assert.deepEqual(shown.chat, { chat_id: run.agentId, state: "idle", branch: "feat/login", commits: 1 });
    const refused = await startTask(s.ctx, { task: "TST-FX001", profile: "Review" });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /can still be continued/);
    assert.equal(s.dashboard.runs!.runs.size, 1, "no new run");
    assert.equal(s.task("TST-FX001")?.status, "todo");
    // start_tasks, the autopilot and the queue ask the same check: refused, never a second run.
    assert.equal((await startPlan(s.ctx, { tasks: ["TST-FX001"] })).tasks[0]!.decision, "refused");
    const set = await startSet(s.ctx, { tasks: ["TST-FX001"] });
    assert.deepEqual(set.started, []);
    assert.equal(s.dashboard.runs!.runs.size, 1);

    // The person chooses a new run anyway in the confirmation: it checks and starts in the same workspace.
    const anyway = await uiStartCheck(s.ctx, { task: "TST-FX001", profile: "Review", anyway: false, chat: "new" });
    assert.equal(anyway.error, "");
    assert.equal(anyway.chat, null);
    const again = await startTask(s.ctx, { task: "TST-FX001", profile: "Review" }, { chat: "new" });
    assert.equal(again.ok, true, again.error);
    assert.equal(s.dashboard.runs!.runs.size, 2);
  } finally {
    s.stop();
  }
});

test("once that chat is archived, the start goes on to a new run as it always did", async () => {
  const s = await setup({ profiles: [PROFILE] }, { forge: noPrs() });
  try {
    const root = projectCheckout();
    s.dashboard.projectRoots.set("prj_core", root);
    await startTask(s.ctx, { task: "TST-FX001", profile: "Review" });
    const run = s.dashboard.runs!.byTask("TST-FX001")!;
    await settled(() => Boolean(run.agentId) && run.activity !== "launching");
    const agent = s.fake.agents.get(run.agentId!)!;
    agent.status = "idle";
    await releaseTask(s.ctx, { task: "TST-FX001", to: "todo" });
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, stdio: "ignore" });
    git("checkout", "--quiet", "-B", "feat/login");
    git("commit", "--quiet", "--allow-empty", "-m", "work");
    git("checkout", "--quiet", "main");
    assert.match((await startCheck(s.ctx, { task: "TST-FX001", profile: "Review" })).error, /can still be continued/);
    agent.archivedAt = "2026-12-18T10:00:00Z";
    assert.equal((await startCheck(s.ctx, { task: "TST-FX001", profile: "Review" })).error, "");
  } finally {
    s.stop();
  }
});
