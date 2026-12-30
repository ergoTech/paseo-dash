import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../scripts/test-tmp.mjs";
import type { Decision } from "../shared/decisions.ts";
import { hostNotifications, type HostNotifications, message, NOTIFY_EACH, Notifier, signature } from "./notifications.ts";

type Sent = Parameters<HostNotifications["send"]>[0];

function decision(task: string, over: Partial<NonNullable<Decision["need"]>> = {}, run = "r1"): Decision {
  const need = { task, title: "SECRET title", why: "SECRET prompt", chat_id: "agent-1", kind: "question" as const, next: "SECRET next", space: "ACME", since: "2026-01-01T00:00:00Z", ...over };
  return { key: `need:ACME:${need.kind}:${task}`, task, run, space: "ACME", need, queue: [] };
}

function setup(options: { supported?: boolean; status?: () => string; dir?: string; warmupMs?: number; now?: () => number } = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "notify-"));
  const sent: Sent[] = [];
  const state = { decisions: [] as Decision[], error: "" };
  const host: HostNotifications = {
    send: async (input) => {
      sent.push(input);
      return { status: options.status?.() ?? "sent" };
    },
  };
  const notifier = new Notifier({ dataDir: dir, host: options.supported === false ? undefined : host, owner: () => true, read: async () => ({ ...state }), warmupMs: options.warmupMs ?? 0, ...(options.now ? { now: options.now } : {}) });
  const passes = async (count = 2) => {
    for (let i = 0; i < count; i++) await notifier.tick();
  };
  return { dir, sent, state, notifier, passes };
}

test("off by default: nothing is read or sent until the switch is on", async () => {
  const { sent, state, notifier, passes } = setup();
  state.decisions = [decision("ACME-1")];
  await passes();
  assert.equal(notifier.state().enabled, false);
  assert.equal(sent.length, 0);
});

test("turning it on tells nothing of what already waits; a new decision is told once, a changed one again", async () => {
  const { sent, state, notifier, passes } = setup();
  state.decisions = [decision("ACME-1")];
  await notifier.set(true);
  await passes();
  assert.equal(sent.length, 0);
  state.decisions = [decision("ACME-1"), decision("ACME-2")];
  await passes(1);
  assert.equal(sent.length, 0, "seen once: it may still settle");
  await passes(3);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.body, "ACME-2: an agent asks you a question");
  state.decisions = [decision("ACME-1"), decision("ACME-2", { why: "another question" })];
  await passes();
  assert.equal(sent.length, 2);
});

test("a decision that leaves and returns, and a restart, send nothing again", async () => {
  const first = setup();
  await first.notifier.set(true);
  first.state.decisions = [decision("ACME-1")];
  await first.passes();
  first.state.decisions = [];
  await first.passes();
  first.state.decisions = [decision("ACME-1")];
  await first.passes();
  assert.equal(first.sent.length, 1);
  const again = setup({ dir: first.dir });
  again.state.decisions = [decision("ACME-1")];
  await again.passes(3);
  assert.equal(again.sent.length, 0);
});

test("a backlog is a few notifications and one summary", async () => {
  const { sent, state, notifier, passes } = setup();
  await notifier.set(true);
  state.decisions = Array.from({ length: 10 }, (_, i) => decision(`ACME-${i + 1}`));
  await passes(4);
  assert.equal(sent.length, NOTIFY_EACH + 1);
  assert.equal(sent.at(-1)!.body, `${10 - NOTIFY_EACH} more decisions wait for you`);
});

test("rate limited is tried again; suppressed is not", async () => {
  let status = "rate_limited";
  const { sent, state, notifier, passes } = setup({ status: () => status });
  await notifier.set(true);
  state.decisions = [decision("ACME-1")];
  await passes();
  status = "suppressed";
  await passes(3);
  assert.equal(sent.length, 2);
  assert.equal(notifier.state().last, "suppressed");
});

test("switching it off stops it, and on again records what waits without telling it", async () => {
  const { sent, state, notifier, passes, dir } = setup();
  await notifier.set(true);
  await notifier.set(false);
  state.decisions = [decision("ACME-1")];
  await passes();
  await notifier.set(true);
  await passes();
  assert.equal(sent.length, 0);
  assert.equal(JSON.parse(readFileSync(join(dir, "notifications.json"), "utf8")).enabled, true);
});

test("a failed read records nothing", async () => {
  const { sent, state, notifier, passes } = setup();
  state.error = "not started";
  await notifier.set(true);
  state.error = "";
  state.decisions = [decision("ACME-1")];
  await passes(3);
  assert.equal(sent.length, 0, "the first good read is the baseline");
});

test("a host without notifications cannot be switched on", async () => {
  const { notifier } = setup({ supported: false });
  const answer = await notifier.set(true);
  assert.equal(answer.enabled, false);
  assert.equal(answer.supported, false);
  assert.match(answer.error, /0\.18/);
  assert.equal(hostNotifications({}), undefined);
});

test("no title, reason or queue text is in a notification", () => {
  const queue: Decision = {
    key: "queue:q1:now",
    task: "SECRET task text",
    run: "",
    space: "",
    need: null,
    queue: [{ id: "q1", title: "SECRET", why: "SECRET", task: "SECRET task text", run: "", command: "SECRET", ready_when: "", ready_at: "now", seen: false }],
  };
  for (const d of [decision("ACME-1"), queue]) assert.doesNotMatch(JSON.stringify(message(d)), /SECRET/);
});

test("a tap opens the chat of a question and the task of a review", () => {
  assert.deepEqual(message(decision("ACME-1")).open, { type: "agent", agentId: "agent-1" });
  assert.deepEqual(message(decision("ACME-1", { kind: "accept", chat_id: "" })).open, { type: "screen", screenId: "task", params: { task: "ACME-1" } });
  assert.deepEqual(message(decision("", { kind: "sync", chat_id: "" })).open, { type: "screen", screenId: "space", params: { tab: "decisions", space: "ACME" } });
});

test("a reading's age and the unread-forge mark do not make a new decision", () => {
  const a = decision("ACME-1", { kind: "qa", why: "Trello card x, 5m ago" });
  const b = decision("ACME-1", { kind: "qa", why: "Trello card x, 2h ago · forge not read: may be out of date" });
  assert.equal(signature(a), signature(b));
  assert.notEqual(signature(a), signature(decision("ACME-1", { kind: "qa", why: "Trello card x" }, "r2")));
});

test("after a restart an interim reading is not announced; a question is, and later news once warmed up", async () => {
  const first = setup();
  await first.notifier.set(true);
  first.state.decisions = [decision("ACME-1", { kind: "merged", chat_id: "" })];
  await first.passes();
  assert.equal(first.sent.length, 1);
  let clock = 0;
  const again = setup({ dir: first.dir, warmupMs: 1000, now: () => clock });
  again.state.decisions = [decision("ACME-1", { kind: "answer" }), decision("ACME-2")];
  await again.passes();
  assert.deepEqual(again.sent.map((s) => s.body), ["ACME-2: an agent asks you a question"]);
  again.state.decisions = [decision("ACME-1", { kind: "merged", chat_id: "" }), decision("ACME-2")];
  await again.passes();
  assert.equal(again.sent.length, 1);
  clock = 2000;
  again.state.decisions = [...again.state.decisions, decision("ACME-3", { kind: "accept", chat_id: "" })];
  await again.passes();
  assert.equal(again.sent.length, 2);
});

test("reading times and a sub-agent's state do not make a new decision", () => {
  const qa = (at: string) => signature(decision("ACME-1", { kind: "qa", why: `Trello card x open when read ${at}` }));
  assert.equal(qa("2026-01-02 14:03Z"), qa("2026-01-03 09:00Z"));
  assert.equal(signature(decision("ACME-1", { kind: "subagent", why: "is at work" })), signature(decision("ACME-1", { kind: "subagent", why: "is idle" })));
  const gone = (why: string) => signature(decision("ACME-1", { kind: "gone", why, gone: { evidence: "qa", record: false } }));
  assert.equal(gone("card, 9m a…"), gone("card, 10m …"));
});
