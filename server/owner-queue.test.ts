import "../scripts/test-tmp.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { QUEUE_MAX_BYTES, QUEUE_MAX_ITEMS } from "../shared/owner-queue.ts";
import { OwnerQueue, parseOwnerQueue, readQueueFile } from "./owner-queue.ts";

const roots: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "owner-queue-test-"));
  roots.push(dir);
  return dir;
};
after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const item = (over: Record<string, unknown> = {}) => ({ id: "a", title: "Merge it", state: "ready", why: "because", task: "ERG-1", command: "glab mr merge 1", ready_at: "t1", verify: [{ cmd: ["rm", "-rf", "/"] }], ...over });
const file = (items: unknown[], over: Record<string, unknown> = {}) => JSON.stringify({ version: 1, updated_at: "x", items, ...over });

test("a valid file gives its ready and waiting items; verify and extra fields are ignored", () => {
  const parsed = parseOwnerQueue(file([item(), item({ id: "b", state: "waiting", ready_when: "after the build" })]));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.items.map((i) => [i.id, i.state]), [["a", "ready"], ["b", "waiting"]]);
  assert.equal(parsed.items[0]!.command, "glab mr merge 1");
  assert.equal(parsed.items[1]!.ready_when, "after the build");
  assert.ok(!("verify" in parsed.items[0]!));
});

test("done, dropped and unknown states are not shown; items without id, title or state are skipped; a repeated id counts once", () => {
  const parsed = parseOwnerQueue(file([item({ id: "d", state: "done" }), item({ id: "e", state: "dropped" }), item({ id: "f", state: "paused" }), item({ id: "" }), item({ id: "g", title: "" }), { id: "h", title: "t" }, "text", null, item({ id: "a" }), item({ id: "a", title: "again" })]));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.items.map((i) => i.id), ["a"]);
  assert.equal(parsed.items[0]!.title, "Merge it");
});

test("a missing or mistyped optional field reads as empty", () => {
  const parsed = parseOwnerQueue(file([{ id: "a", title: "t", state: "ready", why: 5, command: ["x"] }]));
  assert.ok(parsed.ok);
  assert.deepEqual({ ...parsed.items[0] }, { id: "a", title: "t", state: "ready", why: "", task: "", run: "", command: "", ready_when: "", ready_at: "" });
});

test("a broken, partial or wrongly shaped file is refused with a reason", () => {
  const whole = file([item()]);
  for (const bad of [whole.slice(0, 40), "", "null", "[]", file([item()], { version: 2 }), JSON.stringify({ items: [] }), JSON.stringify({ version: 1, items: {} })]) {
    const parsed = parseOwnerQueue(bad);
    assert.equal(parsed.ok, false, bad);
    assert.ok(!parsed.ok && parsed.reason.length > 0);
    assert.ok(!parsed.ok && !parsed.reason.includes("Merge"), "no quote of the text");
  }
});

test("too many items or too many bytes refuse the whole file", () => {
  const many = parseOwnerQueue(file(Array.from({ length: QUEUE_MAX_ITEMS + 1 }, (_, i) => item({ id: `i${i}` }))));
  assert.ok(!many.ok && /items/.test(many.reason));
  const edge = parseOwnerQueue(file(Array.from({ length: QUEUE_MAX_ITEMS }, (_, i) => item({ id: `i${i}` }))));
  assert.ok(edge.ok && edge.items.length === QUEUE_MAX_ITEMS);
  const big = parseOwnerQueue("x".repeat(QUEUE_MAX_BYTES + 1));
  assert.ok(!big.ok && /larger/.test(big.reason));
});

test("long text is cut, control characters are dropped, markup stays as plain text", () => {
  const parsed = parseOwnerQueue(file([item({ title: `<b>x</b>\u0007${"y".repeat(1000)}`, command: "z".repeat(5000) })]));
  assert.ok(parsed.ok);
  assert.ok(parsed.items[0]!.title.startsWith("<b>x</b>y"));
  assert.ok(parsed.items[0]!.title.length <= 300 && parsed.items[0]!.title.endsWith("…"));
  assert.ok(parsed.items[0]!.command.length <= 2000);
});

test("readQueueFile: missing, relative, a directory and an oversized file are reasons; a good file reads", async () => {
  const dir = scratch();
  const path = join(dir, "q.json");
  assert.ok(!(await readQueueFile(path)).ok);
  assert.ok(!(await readQueueFile("relative.json")).ok);
  assert.ok(!(await readQueueFile(dir)).ok);
  writeFileSync(path, "x".repeat(QUEUE_MAX_BYTES + 10));
  const big = await readQueueFile(path);
  assert.ok(!big.ok && /larger/.test(big.reason));
  writeFileSync(path, file([item()]));
  assert.ok((await readQueueFile(path)).ok);
});

const make = (dir: string, lines: string[] = []) => new OwnerQueue({ dataDir: dir, poll: 3_600_000, log: (l) => lines.push(l) });

test("nothing is read while the path is empty", async () => {
  const queue = make(scratch());
  await queue.refresh();
  assert.deepEqual(queue.view(), { enabled: false, ready: [], waiting: [], unseen: 0, reason: "", read_at: "" });
});

test("the last good snapshot stays when the file goes missing or breaks, with the reason, and the log says it once", async () => {
  const dir = scratch();
  const path = join(dir, "q.json");
  const lines: string[] = [];
  const queue = make(dir, lines);
  writeFileSync(path, file([item(), item({ id: "w", state: "waiting" })]));
  await queue.setPath(path);
  try {
    assert.equal(queue.view().ready.length, 1);
    assert.equal(queue.view().reason, "");
    renameSync(path, `${path}.gone`);
    for (let i = 0; i < 3; i++) await queue.refresh();
    let view = queue.view();
    assert.equal(view.ready.length, 1, "last good snapshot kept");
    assert.equal(view.waiting.length, 1);
    assert.match(view.reason, /^файл не читається: /);
    assert.equal(lines.length, 1, "one log line for three polls with the same reason");
    writeFileSync(path, "{ not json");
    await queue.refresh();
    view = queue.view();
    assert.equal(view.ready.length, 1);
    assert.match(view.reason, /JSON/);
    assert.equal(lines.length, 2, "a different reason is logged once more");
    writeFileSync(path, file([item({ id: "n", title: "New" })]));
    await queue.refresh();
    view = queue.view();
    assert.equal(view.reason, "");
    assert.deepEqual(view.ready.map((i) => i.id), ["n"]);
  } finally {
    queue.stop();
  }
});

test("a done item vanishes at the next read", async () => {
  const dir = scratch();
  const path = join(dir, "q.json");
  const queue = make(dir);
  writeFileSync(path, file([item()]));
  await queue.setPath(path);
  writeFileSync(path, file([item({ state: "done" })]));
  await queue.refresh();
  assert.equal(queue.view().ready.length, 0);
  queue.stop();
});

test("seen is the id with its ready_at: a new ready_at shows again, and it survives a restart", async () => {
  const dir = scratch();
  const path = join(dir, "q.json");
  const queue = make(dir);
  writeFileSync(path, file([item(), item({ id: "b", ready_at: "t9" })]));
  await queue.setPath(path);
  assert.equal(queue.view().unseen, 2);
  queue.markSeen([{ id: "a", ready_at: "t1" }]);
  assert.equal(queue.view().unseen, 1);
  // A stale mark (the ready_at the item no longer has) marks nothing.
  queue.markSeen([{ id: "b", ready_at: "old" }]);
  assert.equal(queue.view().unseen, 1);
  const reopened = make(dir);
  await reopened.refresh();
  assert.equal(reopened.view().unseen, 1, "kept in the data directory");
  // The item turns ready again with a new ready_at.
  writeFileSync(path, file([item({ ready_at: "t2" }), item({ id: "b", ready_at: "t9" })]));
  await reopened.refresh();
  assert.equal(reopened.view().unseen, 2);
  reopened.markSeen(reopened.view().ready.map((i) => ({ id: i.id, ready_at: i.ready_at })));
  assert.equal(reopened.view().unseen, 0);
  queue.stop();
  reopened.stop();
});

test("the queue file is never written, and a relative path is refused", async () => {
  const dir = scratch();
  const path = join(dir, "q.json");
  const text = file([item()]);
  writeFileSync(path, text);
  const queue = make(dir);
  await queue.setPath(path);
  queue.markSeen([{ id: "a", ready_at: "t1" }]);
  assert.equal(readFileSync(path, "utf8"), text);
  assert.ok(existsSync(join(dir, "owner-queue-seen.json")));
  await assert.rejects(queue.setPath("relative/q.json"), /absolute/);
  assert.equal(queue.getPath(), path);
  queue.stop();
});

test("an id over its limit is skipped, an item called __proto__ can be marked seen, bidi marks are dropped", async () => {
  const parsed = parseOwnerQueue(file([item({ id: "x".repeat(200) }), item({ id: "x".repeat(200) + "y" }), item({ id: "__proto__", command: "ls\u202e -la\u200b" })]));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.items.map((i) => i.id), ["__proto__"]);
  assert.equal(parsed.items[0]!.command, "ls -la");
  const dir = scratch();
  const path = join(dir, "q.json");
  writeFileSync(path, file([item({ id: "__proto__" })]));
  const queue = make(dir);
  await queue.setPath(path);
  queue.markSeen([{ id: "__proto__", ready_at: "t1" }]);
  assert.equal(queue.view().unseen, 0);
  queue.stop();
});

test("a FIFO as the path is a reason, not a hang", async () => {
  const dir = scratch();
  const path = join(dir, "fifo");
  const { spawnSync } = await import("node:child_process");
  if (spawnSync("mkfifo", [path]).status !== 0) return;
  const read = await readQueueFile(path);
  assert.ok(!read.ok && /not a file/.test(read.reason));
});

test("the first read finishes before the first view", async () => {
  const dir = scratch();
  const path = join(dir, "q.json");
  writeFileSync(path, file([item()]));
  writeFileSync(join(dir, "owner-queue.json"), JSON.stringify({ version: 1, path }));
  const queue = make(dir);
  queue.start();
  await queue.whenRead();
  assert.equal(queue.view().ready.length, 1);
  queue.stop();
});
