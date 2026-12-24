import { test } from "node:test";
import assert from "node:assert/strict";
import { setAutopilot } from "../queue.ts";
import { type FakePaseoOptions, settled } from "../runner/testing.ts";
import { startCheck, uiStartCheck } from "./reads.ts";
import { startSet } from "./start-set.ts";
import { setup } from "./testing.ts";
import { createTask, startTask } from "./writes.ts";

/**
 * This Mac's required Auto mode (server/runner/profiles.ts): every way a start is asked for resolves
 * the provider's Auto mode or is refused with nothing created.
 */

const AUTO = { id: "auto", label: "Auto mode", colorTier: "moderate" };
const BYPASS = { id: "bypassPermissions", label: "Bypass", colorTier: "dangerous" };

async function strict(options: FakePaseoOptions = {}) {
  const s = await setup(options);
  assert.equal(setAutopilot(s.ctx, { start_strict_auto: true }).ok, true);
  return s;
}
type Setup = Awaited<ReturnType<typeof setup>>;

const modes = (s: Setup) => [...s.fake.agents.values()].map((a) => (a.request as { config?: { modeId?: string } }).config?.modeId);
const created = (s: Setup) => s.fake.calls.filter((c) => c.kind.startsWith("workspace") || c.kind.startsWith("agent")).length;

/** The start is refused by the preview, the single start and the batch, and nothing is made or claimed. */
async function refused(s: Setup, why: RegExp) {
  const check = await uiStartCheck(s.ctx, { anyway: false, task: "TST-FX001" });
  assert.match(check.error, why);
  assert.match(check.error, /Auto mode is required on this Mac.*Nothing was started\.$/);
  assert.equal(check.mode_id, "");
  assert.match((await startCheck(s.ctx, { task: "TST-FX001" })).error, why);
  const single = await startTask(s.ctx, { task: "TST-FX001" });
  assert.equal(single.ok, false);
  assert.match(single.error, why);
  const batch = await startSet(s.ctx, { tasks: ["TST-FX001"] });
  assert.deepEqual(batch.started, []);
  assert.equal(created(s), 0);
  assert.equal(s.dashboard.runs!.runs.size, 0);
  assert.equal(s.task("TST-FX001")?.status, "todo");
}

test("the preview, the start and the agent carry the same Auto mode, and only it is offered", async () => {
  const s = await strict({ modes: { claude: { defaultModeId: "bypassPermissions", modes: [BYPASS, { id: "plan", label: "Plan Mode", colorTier: "planning" }, AUTO] } } });
  try {
    const check = await uiStartCheck(s.ctx, { anyway: false, task: "TST-FX001" });
    assert.equal(check.error, "");
    assert.equal(check.mode_id, "auto");
    assert.match(check.mode, /required on this Mac/);
    assert.deepEqual(check.modes.map((m) => m.id), ["auto"]);
    const started = await startTask(s.ctx, { task: "TST-FX001" });
    assert.equal(started.ok, true, started.error);
    assert.equal(started.mode, check.mode);
    await settled(() => s.dashboard.runs!.byTask("TST-FX001")!.activity !== "launching");
    assert.deepEqual(modes(s), ["auto"]);
  } finally {
    s.stop();
  }
});

test("a batch start uses Codex's Auto-review, never its Default Permissions that are named auto", async () => {
  const s = await strict({ providers: ["codex"] });
  try {
    const batch = await startSet(s.ctx, { tasks: ["TST-FX001"] });
    assert.equal(batch.started.length, 1, JSON.stringify(batch));
    await settled(() => s.dashboard.runs!.byTask("TST-FX001")!.activity !== "launching");
    assert.deepEqual(modes(s), ["auto-review"]);
  } finally {
    s.stop();
  }
});

test("an automatic start resolves Auto, and a refused one says so and starts nothing", async () => {
  for (const [options, expected] of [
    [{}, ["auto"]],
    [{ modes: "fail" }, []],
  ] as const) {
    const s = await strict(options);
    try {
      const task = await createTask(s.ctx, { title: "Fresh one", project: "core", brief: "Do the fresh thing." }, "dashboard");
      assert.equal(task.start, "queued", task.error);
      if (expected.length) await settled(() => s.fake.agents.size === 1);
      else {
        assert.match(task.start_note, /cannot start: Auto mode is required/);
        await s.dashboard.autopilot!.pass(s.ctx);
      }
      assert.deepEqual(modes(s), expected);
      if (!expected.length) assert.equal(s.task(task.id)?.status, "todo");
    } finally {
      s.stop();
    }
  }
});

test("missing modes, a loading provider and a provider without an Auto mode are refusals", async () => {
  for (const [options, why] of [
    [{ modes: "fail" }, /modes could not be read/],
    [{ modes: { claude: { status: "loading", modes: [AUTO] } } }, /still loading/],
    [{ modes: {} }, /no Auto mode for claude/],
    [{ modes: { claude: { modes: [BYPASS, { ...AUTO, colorTier: "dangerous" }] } } }, /no Auto mode for claude/],
    // A changed provider: the profile now names one whose `auto` is something else.
    [{ profiles: [{ id: "p", name: "Other", provider: "codex" }], providers: ["claude", "codex"], modes: { codex: { modes: [{ id: "auto", label: "Default Permissions", colorTier: "moderate" }] } } }, /no Auto mode for codex/],
  ] as const) {
    const s = await strict(options as unknown as FakePaseoOptions);
    try {
      const profile = "profiles" in options ? { profile: "Other" } : {};
      if ("profiles" in options) {
        assert.match((await uiStartCheck(s.ctx, { anyway: false, task: "TST-FX001", ...profile })).error, why);
        assert.equal((await startTask(s.ctx, { task: "TST-FX001", ...profile })).ok, false);
        assert.equal(created(s), 0);
      } else await refused(s, why);
    } finally {
      s.stop();
    }
  }
});

test("a profile or a picked mode other than Auto is refused, not overridden", async () => {
  const profiles = [{ id: "p", name: "Claude", provider: "claude", modeId: "bypassPermissions" }];
  const s = await strict({ profiles, modes: { claude: { modes: [BYPASS, AUTO] } } });
  try {
    const check = await uiStartCheck(s.ctx, { anyway: false, task: "TST-FX001", profile: "Claude" });
    assert.match(check.error, /the profile «Claude» asks for «bypassPermissions»\. Change the profile/);
    assert.equal((await startTask(s.ctx, { task: "TST-FX001", profile: "Claude" })).ok, false);
    assert.match((await uiStartCheck(s.ctx, { anyway: false, task: "TST-FX001", mode: "bypassPermissions" })).error, /the picked mode asks for «bypassPermissions»/);
    // The dialog's own Start passes a pick beside the input (index.server.ts).
    assert.equal((await startTask(s.ctx, { task: "TST-FX001" }, { mode: "bypassPermissions" })).ok, false);
    assert.equal(created(s), 0);
    // A person's pick of Auto goes over the profile's mode, as any pick does.
    assert.equal((await uiStartCheck(s.ctx, { anyway: false, task: "TST-FX001", profile: "Claude", mode: "auto" })).mode_id, "auto");
  } finally {
    s.stop();
  }
});

test("without the preference a profile's mode and an unreadable list behave as before", async () => {
  const profiles = [{ id: "p", name: "Claude", provider: "claude", modeId: "bypassPermissions" }];
  const s = await setup({ profiles, modes: "fail" });
  try {
    const check = await uiStartCheck(s.ctx, { anyway: false, task: "TST-FX001", profile: "Claude" });
    assert.equal(check.error, "");
    assert.equal(check.mode_id, "bypassPermissions");
  } finally {
    s.stop();
  }
});
