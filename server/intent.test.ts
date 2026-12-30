import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { instructionsParts, uiStartCheck } from "./api/reads.ts";
import { setup } from "./api/testing.ts";
import { startTask } from "./api/writes.ts";
import { hashText } from "./runner/seen.ts";
import { settled } from "./runner/testing.ts";
import { approveInstructions, readUnattended } from "./unattended.ts";

type S = Awaited<ReturnType<typeof setup>>;
const ID = "TST-TASK1";
/** What an analysis must not be told to do. */
const PUBLISHING = /commit|merge request|pull request|\bpush\b|\bMR\b|\bPR\b|Closes #/i;

const check = (s: S, extra: { intent?: "analysis" | "implement" } = {}) => uiStartCheck(s.ctx, { task: ID, anyway: false, ...extra });
const edit = (path: string, from: string, to: string) => writeFileSync(path, readFileSync(path, "utf8").replace(from, to));
/** The card changed on another machine and fetched here. */
const change = async (s: S, from: string, to: string) => {
  s.f.external("anna", (root) => edit(join(root, "tasks", "TST-TASK1-one.md"), from, to));
  await s.sync().sync();
};
const template = (s: S, text: string) => {
  mkdirSync(join(s.sync().root, "templates"), { recursive: true });
  writeFileSync(join(s.sync().root, "templates", "start-prompt.md"), text);
};
const prompt = (s: S) => String([...s.fake.agents.values()][0]!.request.prompt);

test("an analysis preview never asks to commit or open a change request, whatever the space's template says", async () => {
  const s = await setup();
  try {
    template(s, "Commit, push and open a merge request.\n\n{{brief}}");
    await change(s, "title: one\n", "title: one\nintent: analysis\nissue: https://github.com/acme/core/issues/7\n");
    const shown = await check(s);
    assert.equal(shown.error, "");
    assert.equal(shown.intent, "analysis");
    assert.doesNotMatch(shown.preview.prompt, PUBLISHING);
    assert.match(shown.preview.prompt, /analyze this task, not to implement it/);
    assert.match(shown.preview.prompt, /issues\/7/);
    assert.deepEqual(shown.parts.map((p) => p.key), [`task:${ID}`], "the space's template is not part of an analysis");
  } finally {
    s.stop();
  }
});

test("a card without an intent keeps the implementation prompt; an unknown value reads as analysis and is warned of", async () => {
  const s = await setup();
  try {
    const old = await check(s);
    assert.equal(old.intent, "implement");
    assert.match(old.preview.prompt, /implement this task.*open a merge request/);
    assert.doesNotMatch(old.preview.prompt, /Intent/);
    await change(s, "title: one\n", "title: one\nintent: analyse\n");
    const typo = await check(s);
    assert.equal(typo.intent, "analysis");
    assert.match(typo.preview.warnings.join("\n"), /«analyse» is not known/);
    assert.doesNotMatch(typo.preview.prompt, PUBLISHING);
  } finally {
    s.stop();
  }
});

test("the preview warns of unknown placeholders and a malformed human-label rule, and runs nothing", async () => {
  const s = await setup();
  try {
    template(s, "{{brief}} {{ acceptance }} {{secret}} $(touch /nonexistent) `!id`");
    const space = join(s.sync().root, "space.yaml");
    writeFileSync(space, `${readFileSync(space, "utf8").replace(/^defaults:.*\n(?:[ \t]+.*\n)*/m, "")}defaults:\n  human_labels: { manual: true }\n`);
    const shown = await check(s);
    const warnings = shown.preview.warnings.join("\n");
    assert.match(warnings, /unknown placeholders.*\{\{ acceptance \}\}, \{\{secret\}\}/);
    assert.match(warnings, /human_labels is not a list/);
    assert.ok(shown.preview.prompt.includes("$(touch /nonexistent) `!id`"), "shell text stays text");
    assert.ok(shown.preview.settings.some((row) => row.name === "Template" && /space's templates\/start-prompt\.md/.test(row.value)));
  } finally {
    s.stop();
  }
});

test("a picked intent is kept on the task and is what the agent gets", async () => {
  const s = await setup();
  try {
    const shown = await check(s, { intent: "analysis" });
    assert.equal(shown.intent, "analysis");
    const started = await startTask(s.ctx, { task: ID }, { intent: "analysis", seen: shown.parts.map((p) => p.hash) });
    assert.equal(started.ok, true, started.error);
    await settled(() => s.fake.agents.size === 1);
    assert.equal(prompt(s), shown.preview.prompt);
    assert.doesNotMatch(prompt(s), PUBLISHING);
    assert.match((await s.remoteFile(/TST-TASK1-/))!, /^intent: analysis$/m);
  } finally {
    s.stop();
  }
});

test("a start refuses when the template was removed or the intent changed since the confirmation", async () => {
  const s = await setup();
  try {
    template(s, "{{brief}}");
    const shown = await check(s);
    rmSync(join(s.sync().root, "templates", "start-prompt.md"));
    const removed = await startTask(s.ctx, { task: ID }, { seen: shown.parts.map((p) => p.hash) });
    assert.match(removed.error, /instructions changed after the confirmation/);
    const shifted = await startTask(s.ctx, { task: ID }, { shown: { ...shown, intent: "analysis" } });
    assert.match(shifted.error, /intent changed/);
    assert.equal(s.fake.agents.size, 0);
  } finally {
    s.stop();
  }
});

test("an approval does not survive a changed intent or a removed template", async () => {
  const s = await setup();
  try {
    template(s, "{{brief}}");
    const read = async () => (await readUnattended(s.ctx, { task: ID })).parts;
    const first = await read();
    assert.equal(approveInstructions(s.ctx, { task: ID, hashes: first.map((p) => p.hash) }).ok, true);
    assert.deepEqual((await read()).map((p) => p.state), ["approved", "approved"]);

    rmSync(join(s.sync().root, "templates", "start-prompt.md"));
    const removed = await read();
    assert.deepEqual(removed.map((p) => p.state), ["approved", "changed"]);

    await change(s, "title: one\n", "title: one\nintent: analysis\n");
    const analysis = await read();
    assert.deepEqual(analysis.map((p) => p.state), ["changed"]);
    assert.match(analysis[0]!.diff.map((l) => l.text).join("\n"), /Intent: analysis only/);
  } finally {
    s.stop();
  }
});

test("a queued confirmation that covered a template does not outlive its removal", async () => {
  const s = await setup();
  try {
    template(s, "{{brief}}");
    const { autopilot } = s.dashboard;
    const confirmed = (await check(s)).parts.map((p) => p.name);
    assert.equal(confirmed.length, 2);
    const parts = await instructionsParts(s.dashboard.spaces.get("TST")!, s.sync().plan.entities.get(ID)!, s.dashboard);
    autopilot!.queue("TST", [{ task: ID, accepted: parts.map((p) => hashText(p.text)) }]);
    rmSync(join(s.sync().root, "templates", "start-prompt.md"));
    await autopilot!.pass(s.ctx);
    assert.equal(s.fake.agents.size, 0, "the built-in template was never confirmed");
    assert.deepEqual((await readUnattended(s.ctx, { task: ID })).parts.map((p) => p.key), [`task:${ID}`, "template"]);
  } finally {
    s.stop();
  }
});
