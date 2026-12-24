import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sh } from "./sync/testing.ts";
import { setup } from "./api/testing.ts";
import { listTasks } from "./api/reads.ts";
import { createTask, updateTask } from "./api/writes.ts";
import { nextTask } from "./queue.ts";
import type { tasksNextRpc } from "../shared/ui.ts";
import type { RpcInput } from "@getpaseo/plugin";

/**
 * "Start next" with the Tasks tab's filters (server/queue.ts): only a task the tab lists for them.
 * The fixture (api/testing.ts): TST-FX001 "Fix flaky login test", TST-TASK1 and TST-TASK2 are ready,
 * in that order.
 */

type S = Awaited<ReturnType<typeof setup>>;

async function world(): Promise<S> {
  const s = await setup({ profiles: [] });
  s.f.external("ergo", (root) => {
    const path = join(root, "space.yaml");
    writeFileSync(path, `${readFileSync(path, "utf8")}people:\n  me: { name: Ergo, emails: [me@example.com] }\n`);
  });
  await s.sync().sync();
  // The plugin's clone answers who this machine is.
  sh(s.sync().root, "config", "user.email", "me@example.com");
  const done = await updateTask(s.ctx, { task: "TST-TASK2", add_labels: ["picked"] });
  assert.equal(done.ok, true, done.error);
  return s;
}

const next = (s: S, input: RpcInput<typeof tasksNextRpc>) => nextTask(s.ctx, input);
const nothing = async (s: S, input: RpcInput<typeof tasksNextRpc>, why: RegExp) => {
  const answer = await next(s, input);
  assert.equal(answer.task, "");
  assert.match(answer.error, why);
};

test("a label and Mine pick the listed task, not a higher ranked one outside them", async () => {
  const s = await world();
  try {
    assert.equal((await next(s, {})).task, "TST-FX001");
    assert.equal((await next(s, { space: "TST", label: "picked" })).task, "TST-TASK2");

    await nothing(s, { mine: true, label: "picked" }, /^In the selected tasks: /);
    const listed = await listTasks(s.ctx, { mine: true, limit: 50 });
    assert.equal((await updateTask(s.ctx, { task: "TST-TASK2", assignee: "me" })).ok, true);
    assert.ok(!listed.tasks.some((t) => t.id === "TST-TASK2"));
    assert.equal((await next(s, { mine: true, label: "picked" })).task, "TST-TASK2");
  } finally {
    s.stop();
  }
});

test("no match, or a status with no todo task, starts nothing instead of widening", async () => {
  const s = await world();
  try {
    await nothing(s, { label: "absent" }, /^In the selected tasks: No task is ready to start/);
    await nothing(s, { status: "done" }, /^In the selected tasks: No task is ready to start/);
    await nothing(s, { status: "review", label: "picked" }, /^In the selected tasks: /);
    assert.equal((await next(s, { status: "todo", label: "picked" })).task, "TST-TASK2");
    await nothing(s, { space: "NOPE" }, /NOPE/);
  } finally {
    s.stop();
  }
});

test("words pick a task only as the list matches them exactly: not by a typo, the other layout or some of the words", async () => {
  const s = await world();
  try {
    assert.equal((await next(s, { query: "flaky login" })).task, "TST-FX001");
    await nothing(s, { query: "flakky" }, /only with a typo/);
    // «flaky» typed on the Ukrainian layout.
    await nothing(s, { query: "адфлн" }, /other keyboard layout/);
    await nothing(s, { query: "flaky zebra" }, /partial matches/);
    await nothing(s, { query: "zebra" }, /No task is ready to start/);
  } finally {
    s.stop();
  }
});

test("an exact match that cannot start does not give way to a startable inexact one", async () => {
  const s = await world();
  try {
    const made = await createTask(s.ctx, { space: "TST", title: "Flakey build", project: "core", brief: "b", status: "inbox" }, "dashboard");
    assert.equal(made.ok, true, made.error);
    // The list shows the draft for "flakey"; TST-FX001's "flaky" would match only with a typo.
    await nothing(s, { query: "flakey" }, /No task is ready to start/);
  } finally {
    s.stop();
  }
});
