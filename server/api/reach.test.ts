import "../../scripts/test-tmp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BOARD_COLUMN_LIMIT, BOARD_DONE_LIMIT, rankBlocked, uiBoardRpc } from "../../shared/board.ts";
import { LIVE_LIMIT } from "../../shared/overview.ts";
import { PR_URL, reconcileSetup } from "../reconcile/testing.ts";
import { readLive, readOverview } from "../overview.ts";
import { listInbox, listTasks, readBoard } from "./reads.ts";
import { setup } from "./testing.ts";
import { updateTask } from "./writes.ts";

/**
 * Every matching record is reachable past the lists' default limits, once each (JOBBY-ZBG2F). The
 * default answers stay as they were: an extent is asked for, never assumed.
 */

/** Task files `TST-<prefix>000…` with the same front matter. */
const many = (prefix: string, count: number, front: (i: number) => string) => (root: string) => {
  for (let i = 0; i < count; i += 1) {
    const id = `TST-${prefix}${String(i).padStart(5 - prefix.length, "0")}`;
    writeFileSync(join(root, "tasks", `${id}-bulk.md`), `---\nid: ${id}\ntype: task\ntitle: Bulk ${prefix} ${i}\nproject: core\ncreated: 2026-11-20T10:00:00Z\n${front(i)}---\n\n## Brief\n\nBulk.\n`);
  }
};

const unique = (ids: string[]) => assert.equal(new Set(ids).size, ids.length, "no record twice");
const done = (i: number) => `status: done\nrun_ended: 2026-11-21T10:${String(i % 60).padStart(2, "0")}:00Z\n`;

type Ctx = Parameters<typeof listTasks>[0];

/** Every page of tasks.list, as the Tasks tab reads them. */
async function allTasks(ctx: Ctx, status: "open" | "all" = "open") {
  const ids: string[] = [];
  for (let offset = 0; ; offset += 50) {
    const page = await listTasks(ctx, { status, limit: 50, offset });
    assert.equal(page.error, "");
    ids.push(...page.tasks.map((t) => t.id));
    if (ids.length >= page.total || page.tasks.length === 0) return { ids, total: page.total };
  }
}

const column = async (ctx: Ctx, name: string, input: Parameters<typeof readBoard>[1] = {}) => (await readBoard(ctx, input)).columns.find((c) => c.column === name)!;

test("201 open drafts: every one is on a page of Tasks and Inbox, and the board column extends to all", async () => {
  const s = await setup();
  try {
    s.f.external("ergo", many("DR", 201, () => "status: inbox\n"));
    await s.settle();

    const tasks = await allTasks(s.ctx);
    unique(tasks.ids);
    assert.equal(tasks.ids.length, tasks.total);
    assert.equal(tasks.ids.filter((id) => id.startsWith("TST-DR")).length, 201);

    const inbox: string[] = [];
    for (let offset = 0; ; offset += 50) {
      const page = await listInbox(s.ctx, { limit: 50, offset });
      inbox.push(...page.items.map((i) => i.id));
      if (inbox.length >= page.total) break;
    }
    unique(inbox);
    assert.equal(inbox.filter((id) => id.startsWith("TST-DR")).length, 201);

    const short = await column(s.ctx, "draft");
    assert.equal(short.tasks.length, BOARD_COLUMN_LIMIT, "the default answer lists no more than before");
    assert.ok(short.total > BOARD_COLUMN_LIMIT);
    assert.ok(rankBlocked(false, short.total - short.tasks.length), "no place in a column that hides cards");
    const whole = await column(s.ctx, "draft", { more: { draft: short.total } });
    unique(whole.tasks.map((t) => t.id));
    assert.equal(whole.tasks.length, whole.total);
    assert.deepEqual(whole.tasks.slice(0, short.tasks.length).map((t) => t.id), short.tasks.map((t) => t.id), "the same order, continued");
    assert.equal(rankBlocked(false, 0), "");
  } finally {
    s.stop();
  }
});

test("51 finished tasks, and an archived-only view past the done limit", async () => {
  const s = await setup();
  try {
    const before = (await column(s.ctx, "done")).total;
    s.f.external("ergo", many("DN", 51 - before, done));
    s.f.external("ergo", many("AR", 53, (i) => `${done(i)}archived: 2026-11-22T10:00:00Z\n`));
    await s.settle();

    const short = await column(s.ctx, "done");
    assert.deepEqual([short.total, short.tasks.length], [51, BOARD_DONE_LIMIT]);
    const whole = await column(s.ctx, "done", { more: { done: 100 } });
    unique(whole.tasks.map((t) => t.id));
    assert.equal(whole.tasks.length, 51);

    const archived = await readBoard(s.ctx, { archived: true });
    assert.equal(archived.columns.filter((c) => c.total > 0).length, 1, "only the done column");
    assert.deepEqual([archived.columns.at(-1)!.total, archived.columns.at(-1)!.tasks.length], [53, BOARD_DONE_LIMIT]);
    const all = await column(s.ctx, "done", { archived: true, more: { done: 100 } });
    unique(all.tasks.map((t) => t.id));
    assert.equal(all.tasks.length, 53);
    assert.ok(all.tasks.every((t) => t.archived));
  } finally {
    s.stop();
  }
});

test("over 200 owner items with a merge list: Live extends to all of them, the list among them once", async () => {
  const s = await reconcileSetup();
  try {
    s.github.prs = [{ n: 50, state: "OPEN", checks: ["SUCCESS"] }];
    await s.card("TST-AC001", `status: todo\nlinks: ["${PR_URL(50)}"]\n`, { acceptance: ["[x] Code works"] });
    // 205 runs this Mac holds with no record of their agent, each the owner's to look at, and 205 cards in review.
    s.f.external("ergo", many("HD", 205, (i) => `status: in_progress\nrun_id: r-bulk-${i}\nrun_by: ergo\nrun_host: ergo-mbp\nrun_started: 2026-11-20T11:00:00Z\n`));
    s.f.external("ergo", many("RV", 205, () => "status: review\n"));
    await s.settle();
    await s.pass();

    const key = (n: { kind: string; task: string; space: string }) => `${n.kind}:${n.task || n.space}`;
    const short = readLive(s.dashboard, {}, "ergo-mbp");
    assert.ok(short.counts.needs_you > LIVE_LIMIT, `owner items: ${short.counts.needs_you}`);
    assert.equal(short.needs_you.length, LIVE_LIMIT);
    assert.equal(short.needs_you.filter((n) => n.kind === "merge").length, 1, "the merge list is in the short read");
    unique(short.needs_you.map(key));
    assert.deepEqual(short.needs_you, readOverview(s.dashboard, { limit: LIVE_LIMIT }, "ergo-mbp").needs_you, "the default is the overview's");

    const whole = readLive(s.dashboard, { more: { needs_you: short.counts.needs_you, review: short.counts.review } }, "ergo-mbp");
    unique(whole.needs_you.map(key));
    assert.equal(whole.needs_you.length, whole.counts.needs_you);
    assert.equal(whole.needs_you.filter((n) => n.kind === "merge").length, 1);
    assert.equal(whole.review.length, whole.counts.review);
    assert.ok(whole.review.length > LIVE_LIMIT);
    const shown = new Set(whole.needs_you.map(key));
    assert.ok(short.needs_you.every((n) => shown.has(key(n))));
  } finally {
    s.stop();
  }
});

test("a plan that changes while it is paged: an extended read stays whole, pages heal on the next pass", async () => {
  const s = await setup();
  try {
    s.f.external("ergo", many("MV", 120, () => "status: inbox\n"));
    await s.settle();
    const first = await listTasks(s.ctx, { status: "open", limit: 50 });
    // A task of a later page moves to the front, between two page reads.
    const moved = "TST-MV110";
    const written = await updateTask(s.ctx, { task: moved, priority: "urgent" });
    assert.equal(written.ok, true, written.error);
    const second = await listTasks(s.ctx, { status: "open", limit: 50, offset: 50 });
    // Offsets may then repeat one row; the tabs drop repeats by id, and the next refresh reads anew.
    const seen = new Set([...first.tasks, ...second.tasks].map((t) => t.id));
    assert.ok(seen.size >= 99, `at most one repeat: ${seen.size}`);
    const again = await allTasks(s.ctx);
    unique(again.ids);
    assert.equal(again.ids.length, again.total);
    // The board is one read, so nothing repeats or is lost whatever moved.
    const drafts = await column(s.ctx, "draft", { more: { draft: 1000 } });
    unique(drafts.tasks.map((t) => t.id));
    assert.equal(drafts.tasks.length, drafts.total);
  } finally {
    s.stop();
  }
});

test("an extent past the contract's bound is refused", () => {
  assert.equal(uiBoardRpc.input.safeParse({ more: { done: 10_001 } }).success, false);
  assert.equal(uiBoardRpc.input.safeParse({ more: { done: 10_000 } }).success, true);
});
