import { test } from "node:test";
import assert from "node:assert/strict";
import type { RunStore } from "./runner/runs.ts";
import { namesTask, OutsideChats } from "./outside-chats.ts";
import { PARENT_AGENT_LABEL } from "./wait.ts";

/**
 * Chats outside the dashboard that name a card (JOBBY-8DE2P). Every name here is made up.
 */

type Listed = { agent: Record<string, unknown>; project?: unknown };

const agent = (id: string, extra: Record<string, unknown> = {}, project?: unknown): Listed => ({
  agent: { id, title: null, status: "idle", labels: {}, pendingPermissions: [], archivedAt: null, cwd: "/x", ...extra },
  ...(project ? { project } : {}),
});

function reader(entries: Listed[], options: { runs?: Record<string, string>; fail?: string; now?: () => number } = {}) {
  const asked: unknown[] = [];
  const paseo = {
    agents: {
      list: async (input: unknown) => {
        asked.push(input);
        if (options.fail) throw new Error(options.fail);
        return { entries, pageInfo: {} };
      },
    },
  };
  const store = { byAgent: (id: string) => (options.runs?.[id] ? { task: options.runs[id] } : undefined) } as unknown as RunStore;
  const chats = new OutsideChats({ paseo: () => paseo as never, runs: () => store, ...(options.now ? { now: options.now } : {}) });
  return { chats, asked };
}

test("an id names a task in either case, as a whole word, with a slug after it", () => {
  assert.equal(namesTask("TST-FX001 · Fix flaky login", "TST-FX001"), true);
  assert.equal(namesTask("tst-fx001", "TST-FX001"), true);
  assert.equal(namesTask("task/tst-fx001-fix-flaky-login", "TST-FX001"), true, "the branch slug");
  assert.equal(namesTask("feat/TST_FX001-login", "TST-FX001"), true, "an underscore reads as a dash");
  assert.equal(namesTask("TST-FX0012", "TST-FX001"), false, "inside a longer id");
  assert.equal(namesTask("xtst-fx001", "TST-FX001"), false, "inside a longer word");
  assert.equal(namesTask("task/tst-fx00", "TST-FX001"), false);
  assert.equal(namesTask("", "TST-FX001"), false);
});

test("a chat names the task by its title, its workspace or its branch, and says which", async () => {
  const { chats } = reader([
    agent("a1", { title: "continue tst-fx001 in the hub" }),
    agent("a2", { title: "something else" }, { workspaceName: "TST-FX001 login", checkout: { currentBranch: "main" } }),
    agent("a3", { title: "nothing" }, { workspaceName: "w", checkout: { currentBranch: "task/tst-fx001-fix-flaky-login-test" } }),
    agent("a4", { title: "other task TST-TASK1" }),
  ]);
  assert.deepEqual(await chats.read(), { ok: true });
  assert.deepEqual(
    chats.of("TST-FX001").map((c) => [c.chat_id, c.matched]),
    [
      ["a1", ["title"]],
      ["a2", ["workspace"]],
      ["a3", ["branch"]],
    ],
  );
  assert.deepEqual(chats.of("TST-TASK1").map((c) => c.chat_id), ["a4"]);
  assert.deepEqual(chats.of("TST-NONE0"), []);
});

test("a chat of the dashboard is not outside it: its label, a run of this Mac, and their sub-agents", async () => {
  const { chats } = reader(
    [
      agent("own", { title: "TST-FX001 · own run", labels: { dashboard: "1" } }),
      agent("run", { title: "TST-FX001 · run of the store" }),
      agent("sub", { title: "TST-FX001 helper", labels: { [PARENT_AGENT_LABEL]: "own" } }),
      agent("deep", { title: "TST-FX001 helper of a helper", labels: { [PARENT_AGENT_LABEL]: "sub" } }),
      agent("sub-of-archived", { title: "TST-FX001 helper of a run no longer listed", labels: { [PARENT_AGENT_LABEL]: "gone-run" } }),
      agent("hub", { title: "hub: TST-FX001" }),
      agent("hub-sub", { title: "TST-FX001 helper of the hub", labels: { [PARENT_AGENT_LABEL]: "hub" } }),
    ],
    { runs: { run: "TST-FX001", "gone-run": "TST-TASK1" } },
  );
  await chats.read();
  assert.deepEqual(chats.of("TST-FX001").map((c) => c.chat_id), ["hub", "hub-sub"]);
});

test("an archived chat is no one's: it is left out when Paseo lists it anyway", async () => {
  const { chats } = reader([agent("old", { title: "TST-FX001", archivedAt: "2026-12-01T00:00:00Z" }), agent("open", { title: "TST-FX001" })]);
  await chats.read();
  assert.deepEqual(chats.of("TST-FX001").map((c) => c.chat_id), ["open"]);
});

test("the chats come working first; the state is the agent's", async () => {
  const { chats } = reader([agent("closed", { title: "TST-FX001", status: "closed" }), agent("busy", { title: "TST-FX001", status: "running" }), agent("rest", { title: "TST-FX001" })]);
  await chats.read();
  assert.deepEqual(chats.of("TST-FX001").map((c) => [c.chat_id, c.state]), [["busy", "working"], ["rest", "idle"], ["closed", "closed"]]);
});

test("a listing under its age answers a read again; an older one asks Paseo; invalidate forgets it", async () => {
  let now = 1_000_000;
  const { chats, asked } = reader([agent("a", { title: "TST-FX001" })], { now: () => now });
  await chats.read(2_000);
  await chats.read(2_000);
  assert.equal(asked.length, 1);
  now += 2_500;
  await chats.read(2_000);
  assert.equal(asked.length, 2);
  chats.invalidate();
  await chats.read(2_000);
  assert.equal(asked.length, 3);
  await Promise.all([chats.read(0), chats.read(0)]);
  assert.equal(asked.length, 4, "two reads at once share one pass");
});

test("a failed read says why, and the next read asks again; nothing old is passed off as current", async () => {
  const now = 5_000;
  const { chats, asked } = reader([], { fail: "daemon busy", now: () => now });
  assert.deepEqual(await chats.read(), { ok: false, error: "daemon busy" });
  assert.deepEqual(await chats.read(), { ok: false, error: "daemon busy" });
  assert.equal(asked.length, 2);
  assert.equal(chats.loaded, false);
});

test("a read does not take a pass that began before the chat changed: it waits for a pass of its own", async () => {
  const entries: Listed[] = [];
  let release: (() => void) | undefined;
  let held = true;
  const paseo = {
    agents: {
      list: async () => {
        const snapshot = [...entries];
        if (held) await new Promise<void>((resolve) => (release = resolve));
        return { entries: snapshot, pageInfo: {} };
      },
    },
  };
  let now = 100;
  const chats = new OutsideChats({ paseo: () => paseo as never, runs: () => undefined, now: () => now });
  const first = chats.read(0);
  // The chat opens while the first pass is under way; the next read must see it.
  entries.push(agent("late", { title: "TST-FX001" }));
  now += 1;
  held = false;
  const second = chats.read(0);
  release?.();
  await Promise.all([first, second]);
  assert.deepEqual(chats.of("TST-FX001").map((c) => c.chat_id), ["late"]);
});
