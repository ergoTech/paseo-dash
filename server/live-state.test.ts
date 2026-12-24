import { test } from "node:test";
import assert from "node:assert/strict";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { pollChanges } from "../client/changes-poll.ts";
import { liveState, syncProblems } from "../client/live-state.ts";

/** What the Live tab may say about its reads (client/live-state.ts), on the query library's own results. */

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Answer = { error: string; items: string[] };

/** A read still on its way, answered or failed by the test. */
function held() {
  let answer!: (value: Answer) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<Answer>((resolve, reject) => ((answer = resolve), (fail = reject)));
  return { read: () => promise, answer, fail };
}

function reading(client: QueryClient, space: string) {
  const server = { answer: (): Promise<Answer> => Promise.resolve({ error: "", items: [] }) };
  const observer = new QueryObserver<Answer>(client, { queryKey: ["dashboard", "overview", space, "board"], queryFn: () => server.answer(), retry: false, enabled: false });
  const off = observer.subscribe(() => {});
  return { server, observer, off, state: (reachable?: boolean) => liveState(observer.getCurrentResult(), reachable), read: () => observer.refetch() };
}

const ok = (...items: string[]) => async () => ({ error: "", items });
const down = async (): Promise<Answer> => {
  throw new Error("disconnected");
};

test("a slow first answer and a failed first read never hold a list; a successful empty answer does", async () => {
  const client = new QueryClient();
  const q = reading(client, "TST");
  const slow = held();
  q.server.answer = slow.read;
  const first = q.read();
  await wait(5);
  assert.deepEqual([q.state().phase, q.state().data], ["initial", undefined]);

  slow.fail(new Error("disconnected"));
  await first;
  assert.deepEqual([q.state().phase, q.state().data, q.state().reason], ["failed", undefined, "disconnected"]);

  // A retry in flight stays failed rather than going back to "Reading…".
  const retry = held();
  q.server.answer = retry.read;
  const second = q.read();
  await wait(5);
  assert.deepEqual([q.state().phase, q.state().reason], ["failed", "the last read failed; reading again"]);

  retry.answer({ error: "", items: [] });
  await second;
  assert.deepEqual([q.state().phase, q.state().data], ["ready", { error: "", items: [] }]);
  q.off();
  client.clear();
});

test("an answer that says why it cannot answer is a failure, not an empty list", async () => {
  const client = new QueryClient();
  const q = reading(client, "NOPE");
  q.server.answer = async () => ({ error: "No space matches «NOPE».", items: [] });
  await q.read();
  assert.deepEqual([q.state().phase, q.state().data, q.state().reason], ["failed", undefined, "No space matches «NOPE»."]);
  q.off();
  client.clear();
});

test("after a disconnect the last answer of that space stays, with its time, until a read succeeds", async () => {
  const client = new QueryClient();
  const one = reading(client, "TST");
  const other = reading(client, "ABC");
  one.server.answer = ok("TST-1");
  await one.read();
  const at = one.state().at;
  assert.ok(at > 0);

  one.server.answer = down;
  await one.read();
  assert.deepEqual([one.state().phase, one.state().data?.items, one.state().at, one.state().reason], ["stale", ["TST-1"], at, "disconnected"]);
  // Another space shows nothing of it.
  other.server.answer = down;
  await other.read();
  assert.deepEqual([other.state().phase, other.state().data, other.state().at], ["failed", undefined, 0]);

  // The next attempt, still in flight, does not clear the warning.
  const next = held();
  one.server.answer = next.read;
  const again = one.read();
  await wait(5);
  assert.equal(one.state().phase, "stale");

  next.answer({ error: "", items: ["TST-2"] });
  await again;
  assert.deepEqual([one.state().phase, one.state().data?.items, one.state().reason], ["ready", ["TST-2"], ""]);
  one.off();
  other.off();
  client.clear();
});

test("the poll alone losing the daemon makes the answer stale before any read fails", async () => {
  const client = new QueryClient();
  const q = reading(client, "TST");
  q.server.answer = ok();
  await q.read();
  assert.equal(q.state(false).phase, "stale");
  assert.equal(q.state(true).phase, "ready");
  q.off();
  client.clear();
});

test("the poll reports an outage after two failures and reads again once it ends, token moved or not", async () => {
  let fail = false;
  let visible = true;
  let listener = () => {};
  const reached: boolean[] = [];
  let reads = 0;
  let changes = 0;
  const stop = pollChanges({
    read: async () => {
      reads++;
      if (fail) throw new Error("offline");
      return { token: "a" };
    },
    changed: async () => void changes++,
    visible: () => visible,
    onVisibility: (l) => {
      listener = l;
      return () => undefined;
    },
    reach: (r) => reached.push(r),
    pauseMs: 1,
  });
  await wait(20);
  assert.deepEqual([reached, changes], [[], 0]);

  // Hidden and back: no outage, nothing to read again.
  visible = false;
  listener();
  await wait(10);
  const hidden = reads;
  await wait(20);
  assert.equal(reads, hidden);
  visible = true;
  listener();
  await wait(20);
  assert.deepEqual([reached, changes], [[], 0]);

  fail = true;
  await wait(30);
  assert.deepEqual([reached, changes], [[false], 0]);
  fail = false;
  await wait(30);
  assert.deepEqual([reached, changes], [[false, true], 1]);
  stop();
});

test("each space on view says its own sync trouble: not pushed, waiting to be pushed, not fetched", () => {
  const space = (key: string, pending: number, error: string) => ({ key, name: `${key} plan`, pending, error, last_sync: "2026-12-24T10:00:00Z" });
  const spaces = [space("AAA", 0, ""), space("BBB", 2, "rejected"), space("CCC", 1, ""), space("DDD", 0, "no network")];
  const all = syncProblems(spaces, "", () => "12:00");
  assert.deepEqual([...all.keys()], ["BBB", "CCC", "DDD"]);
  assert.deepEqual(all.get("BBB"), { mark: "⚠ plan not pushed", text: "BBB: 2 changes not pushed: rejected", failed: true });
  assert.deepEqual(all.get("CCC"), { mark: "push pending", text: "CCC: 1 change waiting to be pushed; other machines do not see it yet.", failed: false });
  assert.equal(all.get("DDD")!.text, "DDD: the plan is not synced since 12:00: no network");
  assert.deepEqual([...syncProblems(spaces, "ccc", () => "").keys()], ["CCC"]);
  assert.deepEqual([...syncProblems(spaces, "Ccc Plan", () => "").keys()], ["CCC"]);
  assert.equal(syncProblems(spaces, "AAA", () => "").size, 0);
});
