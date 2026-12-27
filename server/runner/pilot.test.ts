import { test } from "node:test";
import assert from "node:assert/strict";
import { startCheck } from "../api/reads.ts";
import { setup } from "../api/testing.ts";
import { createTask, startTask } from "../api/writes.ts";
import { TIER_SETTINGS } from "./model-policy.ts";
import { checkPilot, MANUAL_CONSULT_SECTION_MARK, PILOT_EFFORTS, PILOT_MODEL, PILOT_PROVIDER, pilotReadBack } from "./pilot.ts";
import { runSettingsText } from "./run-settings.ts";
import { reportedSettings } from "../tracker/tracker.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readOverview } from "../overview.ts";
import { settled } from "./testing.ts";

const EFFORTS = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
];
const CLAUDE = [
  { id: "claude-opus-5-6", label: "Opus 5.6", isDefault: true, thinkingOptions: EFFORTS, defaultThinkingOptionId: "high" },
  { id: "claude-sonnet-5-6", label: "Sonnet 5.6", thinkingOptions: EFFORTS, defaultThinkingOptionId: "medium" },
];
const PASEO = { profiles: [], providers: ["claude"], models: { claude: CLAUDE } };
type Setup = Awaited<ReturnType<typeof setup>>;

const nothingStarted = (s: Setup) => {
  assert.equal(s.fake.agents.size, 0, "no agent was created");
  assert.equal(s.fake.workspaces.size, 0, "no workspace was created");
  assert.equal(s.task("TST-FX001")!.status, "todo");
  assert.equal(s.dashboard.runs!.byTask("TST-FX001"), undefined, "no run was recorded");
};
const prompt = (s: Setup) => String([...s.fake.agents.values()][0]!.request.prompt);
const config = (s: Setup) => [...s.fake.agents.values()][0]!.request.config as Record<string, unknown>;

test("the pilot's pins are the policy's Sonnet at medium or high", () => {
  assert.deepEqual([PILOT_PROVIDER, PILOT_MODEL, [...PILOT_EFFORTS]], ["claude", TIER_SETTINGS.clear.model, ["medium", "high"]]);
  assert.equal(TIER_SETTINGS.localized.model, PILOT_MODEL);
  assert.ok([TIER_SETTINGS.clear, TIER_SETTINGS.localized].every((tier) => PILOT_EFFORTS.includes(tier.effort)), "what the policy picks, the pilot allows");
});

test("consult manual: the read-back, the start and the agent agree on Claude Sonnet 5.6, and the agent is told to ask and wait", async () => {
  const s = await setup(PASEO);
  try {
    const check = await startCheck(s.ctx, { task: "TST-FX001", consult: "manual" });
    assert.equal(check.error, "");
    assert.match(check.profile, /model Sonnet 5\.6 \(claude-sonnet-5-6, picked for the task/);
    assert.match(check.consult, /^Consult manual: pinned claude\/claude-sonnet-5-6, effort medium, no fallback model\./);
    assert.match(check.consult, /native advisor: unavailable/);
    assert.match(check.consult, /answer it in the same chat/);
    assert.match(check.consult, /Nothing resumes it on its own/);
    assert.match(check.consult, /not reported by Paseo.*unknown here \(not zero\)/);
    // The sentence God Mode shows, within the 200 characters it keeps of a field.
    assert.ok(check.issue.startsWith("Consult manual, no native advisor: unavailable"), check.issue);
    assert.ok(check.issue.length <= 200, `${check.issue.length}: ${check.issue}`);

    const started = await startTask(s.ctx, { task: "TST-FX001", consult: "manual" });
    assert.equal(started.ok, true, started.error);
    assert.match(started.consult, /^Consult manual: started pinned claude\/claude-sonnet-5-6, effort medium, no fallback model/);
    assert.equal(started.effort, "Medium (medium, picked for the task)");
    const run = s.dashboard.runs!.byTask("TST-FX001")!;
    await settled(() => run.activity !== "launching");
    assert.equal(run.activity, "working", run.error);
    assert.deepEqual(run.pilot, { consult: "manual", provider: "claude", model: "claude-sonnet-5-6", effort: "medium" });
    assert.deepEqual([config(s).provider, config(s).thinkingOptionId], ["claude/claude-sonnet-5-6", "medium"]);

    const text = prompt(s);
    assert.ok(text.includes(MANUAL_CONSULT_SECTION_MARK));
    for (const part of ["Problem", "Evidence", "Attempts", "Options", "Question"]) assert.match(text, new RegExp(part));
    assert.match(text, /End your turn and wait/);
    assert.match(text, /Go on only when the user answers in this same chat/);
    assert.match(text, /no other model or agent is started for you/);
    assert.match(text, /waiting_for "user"/, "with the dashboard tools the blocker is reported as waiting for the user");
    assert.ok(text.trimEnd().endsWith("Ask only at a real blocker, not for routine choices."));
  } finally {
    s.stop();
  }
});

test("a start without consult is as it was: no consult text, no pin, the same prompt up to the section", async () => {
  const plain = await setup(PASEO);
  const piloted = await setup(PASEO);
  try {
    const check = await startCheck(plain.ctx, { task: "TST-FX001" });
    assert.equal(check.consult, "");
    assert.doesNotMatch(check.issue, /Consult/);
    const started = await startTask(plain.ctx, { task: "TST-FX001" });
    assert.equal(started.ok, true, started.error);
    assert.equal(started.consult, "");
    const run = plain.dashboard.runs!.byTask("TST-FX001")!;
    await settled(() => run.activity !== "launching");
    assert.equal(run.pilot, undefined);
    assert.ok(!prompt(plain).includes(MANUAL_CONSULT_SECTION_MARK));

    assert.equal((await startTask(piloted.ctx, { task: "TST-FX001", consult: "manual" })).ok, true);
    await settled(() => piloted.fake.agents.size === 1);
    assert.ok(prompt(piloted).startsWith(prompt(plain).trimEnd()), "the consult section is only added after the ordinary prompt");
    const { provider, modeId, thinkingOptionId, featureValues } = config(piloted);
    const { mcpServers, toolPolicy, ...ordinary } = config(plain);
    assert.deepEqual({ provider, modeId, thinkingOptionId, featureValues }, { provider: ordinary.provider, modeId: ordinary.modeId, thinkingOptionId: ordinary.thinkingOptionId, featureValues: ordinary.featureValues }, "the agent is created with the same settings");
    assert.ok(mcpServers && toolPolicy);
  } finally {
    plain.stop();
    piloted.stop();
  }
});

test("consult native is refused with the reason, in the check and in the start, and starts nothing", async () => {
  const s = await setup(PASEO);
  try {
    const check = await startCheck(s.ctx, { task: "TST-FX001", consult: "native" });
    assert.match(check.error, /native advisor: unavailable/);
    assert.match(check.error, /\/advisor changes ~\/\.claude\/settings\.json/);
    assert.match(check.error, /Messages API advisor tool needs an API client and API billing/);
    assert.equal(check.decision, "refused");
    const started = await startTask(s.ctx, { task: "TST-FX001", consult: "native" });
    assert.equal(started.ok, false);
    assert.match(started.error, /native advisor: unavailable/);
    nothingStarted(s);
  } finally {
    s.stop();
  }
});

test("no fallback: another model, effort or provider, or an unconfirmed one, stops the pilot before anything is created", async () => {
  const cases: [string, NonNullable<Parameters<typeof setup>[0]>, RegExp][] = [
    ["the task's pick is not offered, the provider's default (Opus) would run", { ...PASEO, models: { claude: CLAUDE.filter((m) => m.id !== "claude-sonnet-5-6") } }, /would run on claude-opus-5-6, not claude-sonnet-5-6/],
    ["a profile names another model", { ...PASEO, profiles: [{ id: "p", name: "Review", provider: "claude", model: "claude-opus-5-6" }] }, /would run on claude-opus-5-6, not claude-sonnet-5-6/],
    ["the first provider is not Claude", { providers: ["codex"] }, /provider «codex», not claude/],
    ["Paseo's lists cannot be read", { ...PASEO, models: "fail" }, /lists could not be read/],
    ["the model declares no efforts", { ...PASEO, models: { claude: CLAUDE.map((m) => ({ ...m, thinkingOptions: [], defaultThinkingOptionId: undefined })) } }, /effort is not known/],
    ["a profile names another effort", { ...PASEO, profiles: [{ id: "p", name: "Low", provider: "claude", model: "claude-sonnet-5-6", thinkingOptionId: "low" }] }, /effort would be «low», not medium or high/],
  ];
  for (const [why, paseo, error] of cases) {
    const s = await setup(paseo);
    try {
      const profile = (paseo.profiles ?? [])[0]?.name;
      const input = { task: "TST-FX001", consult: "manual" as const, ...(profile ? { profile } : {}) };
      const check = await startCheck(s.ctx, input);
      assert.match(check.error, error, why);
      assert.match(check.error, /no other model was used instead/, why);
      const started = await startTask(s.ctx, input);
      assert.equal(started.ok, false, why);
      assert.match(started.error, error, why);
      nothingStarted(s);
    } finally {
      s.stop();
    }
  }
});

test("a task the policy sends to Opus is not a Sonnet pilot", async () => {
  const s = await setup(PASEO);
  try {
    const created = await createTask(s.ctx, { space: "TST", title: "Rework the sync architecture", project: "core", brief: "Move it.", acceptance: ["works"], start: false }, "dashboard");
    assert.equal(created.ok, true, created.error);
    const started = await startTask(s.ctx, { task: created.id, consult: "manual" });
    assert.equal(started.ok, false);
    assert.match(started.error, /would run on claude-opus-5-6, not claude-sonnet-5-6/);
    assert.equal(s.fake.agents.size, 0);
  } finally {
    s.stop();
  }
});

test("the start decides again on Paseo's lists read now, not on what the read-back saw a moment ago", async () => {
  const s = await setup({ ...PASEO });
  try {
    assert.equal((await startCheck(s.ctx, { task: "TST-FX001", consult: "manual" })).error, "");
    // Paseo stops offering Sonnet 5.6 between the read-back and the user's yes (the lists are cached a minute otherwise).
    (s.fake as unknown as { options: { models: unknown } }).options.models = { claude: CLAUDE.filter((m) => m.id !== "claude-sonnet-5-6") };
    const started = await startTask(s.ctx, { task: "TST-FX001", consult: "manual" });
    assert.equal(started.ok, false);
    assert.match(started.error, /would run on claude-opus-5-6, not claude-sonnet-5-6/);
    nothingStarted(s);
  } finally {
    s.stop();
  }
});

test("waiting for the answer: nothing is sent to the agent after it asks, and the run waits as a task that needs the user", async () => {
  const s = await setup(PASEO);
  try {
    assert.equal((await startTask(s.ctx, { task: "TST-FX001", consult: "manual" })).ok, true);
    const run = s.dashboard.runs!.byTask("TST-FX001")!;
    await settled(() => run.activity !== "launching");
    const agent = [...s.fake.agents.values()][0]!;
    // The agent asked for advice and ended its turn: Paseo shows it idle.
    agent.status = "idle";
    await s.dashboard.tracker.reconcile();
    await s.dashboard.tracker.reconcile();
    assert.equal(run.activity, "waiting");
    const needed = readOverview(s.dashboard, {}).needs_you.find((c) => (c as { task?: string }).task === "TST-FX001");
    assert.ok(needed, "the idle pilot agent is in Needs you: it waits for the user's answer");
    assert.deepEqual(s.fake.sent, [], "Paseo Dash sent nothing to the agent: it is not resumed, nor answered, on its own");
    assert.equal(s.fake.agents.size, 1, "and no other agent or model was started for the consult");
    // The user answers in the same chat; only that send reaches it.
    await s.fake.api().agents.ref(agent.id).send("Use option 2.");
    assert.deepEqual(s.fake.sent, [{ agentId: agent.id, text: "Use option 2." }]);
  } finally {
    s.stop();
  }
});

test("the run says what Paseo reports against the pin; what it does not report is not called a match", () => {
  const pilot = { consult: "manual" as const, provider: "claude", model: "claude-sonnet-5-6", effort: "medium" };
  assert.equal(
    runSettingsText({ pilot, reported: undefined }),
    "Consult pilot (manual): pinned claude/claude-sonnet-5-6, effort medium. Paseo has not reported provider, model, effort yet",
  );
  assert.match(runSettingsText({ pilot, reported: { effortId: "medium" } }), /Paseo has not reported provider, model yet; the rest match$/);
  assert.match(runSettingsText({ pilot, reported: { providerId: "claude", modelId: "claude-sonnet-5-6", effortId: "medium" } }), /Paseo reports exactly that$/);
  assert.match(runSettingsText({ pilot, reported: { providerId: "claude", modelId: "claude-opus-5-6", effortId: "medium" } }), /Paseo reports model claude-opus-5-6, not claude-sonnet-5-6: it is not what the pilot pinned, check the chat$/);
  assert.doesNotMatch(runSettingsText({ reported: { modeId: "default" } }), /pilot/);
  assert.deepEqual(reportedSettings({ provider: "claude", model: "claude-sonnet-5-6", runtimeInfo: { model: "claude-opus-5-6" } }), { providerId: "claude", modelId: "claude-opus-5-6" });
});

test("checkPilot accepts exactly Claude Sonnet 5.6 at medium or high, each listed by Paseo", () => {
  const settings = {
    provider: "claude/claude-sonnet-5-6",
    modelId: "claude-sonnet-5-6",
    thinkingOptionId: "high",
    model: "Sonnet 5.6",
    effort: "High (high)",
    models: [{ id: "claude-sonnet-5-6", label: "Sonnet 5.6" }],
    efforts: [{ id: "high", label: "High" }],
  } as unknown as Parameters<typeof checkPilot>[0];
  assert.deepEqual(checkPilot(settings), { ok: true, pilot: { consult: "manual", provider: "claude", model: "claude-sonnet-5-6", effort: "high" } });
  assert.equal(checkPilot({ ...settings, models: [] }).ok, false, "a model Paseo's list did not confirm");
  assert.equal(checkPilot({ ...settings, efforts: [] }).ok, false, "an effort Paseo's list did not confirm");
  assert.equal(checkPilot({ ...settings, thinkingOptionId: undefined }).ok, false, "an effort nobody named");
  assert.equal(checkPilot({ ...settings, thinkingOptionId: "max", efforts: [{ id: "max", label: "Max" }] }).ok, false);
});

test("beside a person's-work mark the read-back still fits the 200 characters God Mode keeps, and says manual, the pin and no native", async () => {
  const s = await setup(PASEO);
  try {
    s.f.external("ergo", (root) => {
      const space = join(root, "space.yaml");
      writeFileSync(space, `${readFileSync(space, "utf8")}defaults:\n  human_labels: [manual]\n`);
      const task = join(root, "tasks", "TST-FX001-fix-flaky-login-test.md");
      writeFileSync(task, readFileSync(task, "utf8").replace("status: todo\n", "status: todo\nlabels: [manual]\n"));
    });
    await s.sync().sync();
    const check = await startCheck(s.ctx, { task: "TST-FX001", consult: "manual" });
    assert.equal(check.error, "");
    assert.match(check.human, /^Label manual marks it as a person's work/);
    const seen = check.issue.slice(0, 200);
    assert.ok(seen.startsWith("Label manual marks it as a person's work"), seen);
    assert.match(seen, /Consult manual.*claude-sonnet-5-6 medium pinned.*no native advisor/, seen);
    // Where the mark leaves no room even for the shortest sentence, the consult leads.
    for (const room of [200, 110, 70, 10]) assert.ok(pilotReadBack({ consult: "manual", provider: "claude", model: "claude-sonnet-5-6", effort: "medium" }, room).length > 0);
    assert.match(pilotReadBack({ consult: "manual", provider: "claude", model: "claude-sonnet-5-6", effort: "medium" }, 10), /^Consult manual: claude-sonnet-5-6 medium pinned, no native advisor\.$/);
  } finally {
    s.stop();
  }
});

test("every run records the provider and model Paseo reports, a pilot or not", () => {
  assert.deepEqual(reportedSettings({ currentModeId: "auto", provider: "claude", model: "claude-opus-5-6" }), { modeId: "auto", providerId: "claude", modelId: "claude-opus-5-6" });
});
