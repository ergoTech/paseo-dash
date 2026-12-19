import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "../../shared/model.ts";
import { holdRevision, readHolds, releaseTasks } from "./holds.ts";
import { reconcile } from "./reconcile.ts";
import { setup } from "./testing.ts";
import { startTask } from "./writes.ts";
import { handleTool } from "../agent-tools/tools.ts";
import { DANGLING_RELEASE_FILE } from "../dangling-release.ts";
import { reconcileSetup } from "../reconcile/testing.ts";
import { settled } from "../runner/testing.ts";
import { sh } from "../sync/testing.ts";

/**
 * The dry run of the holds and the batch release (JOBBY-5SZHP, server/api/holds.ts). The plan is
 * written by hand, as a hub leaves it: a done and a canceled card with their runs open, a failed run,
 * a stopped one, one this Mac lost the record of, an agent at work and another machine's run (the
 * fixture's TST-RD002, anna-mbp).
 */

const HOST = "ergo-mbp";

const card = (id: string, status: string, run: string, host = HOST) =>
  `---\nid: ${id}\ntype: task\ntitle: Card ${id}\nstatus: ${status}\nproject: core\nrun_id: ${run}\nrun_by: ergo\nrun_host: ${host}\nrun_branch: task/${id.toLowerCase()}\nrun_started: 2026-10-25T08:00:00.000Z\n---\n\n## Brief\n\nDo it.\n\n## Acceptance\n\n- [x] first\n`;

async function handPlan() {
  const s = await setup();
  s.f.external("ergo", (root) => {
    const put = (id: string, status: string, run: string, host?: string) => writeFileSync(join(root, "tasks", `${id}-card.md`), card(id, status, run, host));
    put("TST-DG001", "done", "r-dg1");
    put("TST-DG002", "canceled", "r-dg2", "anna-mbp");
    put("TST-DG003", "done", "r-dg3");
    put("TST-FA001", "in_progress", "r-fa");
    put("TST-GN001", "in_progress", "r-gn");
    put("TST-NR001", "in_progress", "r-nr");
    put("TST-WK001", "in_progress", "r-wk");
  });
  await s.sync().sync();
  const run = (run_id: string, task: string, activity: string, extra: Record<string, unknown> = {}) =>
    s.dashboard.runs!.put({ run_id, space: "TST", task, project: "core", projectId: "prj_core", branch: `task/${task.toLowerCase()}`, started: "2026-10-25T08:00:00.000Z", attempts: [], claim: "won", activity, activityAt: "2026-10-25T09:00:00.000Z", ...extra } as never);
  run("r-dg1", "TST-DG001", "stopped", { agentId: "a-dg1" });
  run("r-fa", "TST-FA001", "failed", { agentId: "a-fa", error: "provider refused the key" });
  run("r-gn", "TST-GN001", "stopped", { agentId: "a-gn" });
  run("r-wk", "TST-WK001", "working", { agentId: "a-wk" });
  return s;
}

const rowOf = (holds: ReturnType<typeof readHolds>, id: string) => holds.holds.find((h) => h.id === id);

test("holds: every live run with its class, evidence, proposed release and whether Paseo Dash does it itself; nothing is written", async () => {
  const s = await handPlan();
  try {
    const head = sh(s.f.remote, "rev-parse", "main");
    const journal = s.sync().journalEntries.length;
    const holds = readHolds(s.ctx, {});
    assert.equal(holds.error, "");
    assert.deepEqual(holds.counts, { dangling: 3, failed: 1, chat_closed: 0, gone_merged: 0, gone_unmerged: 2, other_mac: 1, live: 1 });
    assert.equal(holds.total, 8);
    assert.deepEqual([holds.releases, holds.refused, holds.agents], ["", "", ""], "the read-back only with items");
    assert.deepEqual(
      holds.holds.map((h) => [h.id, h.class, h.to, h.automatic]),
      [
        ["TST-DG002", "dangling", "canceled", false],
        ["TST-DG003", "dangling", "done", false],
        ["TST-DG001", "dangling", "done", false],
        ["TST-FA001", "failed", "todo", false],
        ["TST-NR001", "gone_unmerged", "", false],
        ["TST-GN001", "gone_unmerged", "", false],
        ["TST-RD002", "other_mac", "", false],
        ["TST-WK001", "live", "", false],
      ],
      "by class, then the oldest first: a run without a record here counts from its start (08:00), one with a record from its last activity (09:00)",
    );
    const dg1 = rowOf(holds, "TST-DG001")!;
    assert.equal(dg1.evidence, "the run was left open on a done task; this Mac has its record");
    assert.match(dg1.next, /^release it to done: only the run ends; Paseo Dash does it by itself once Settings → Runs left open is on$/);
    assert.match(rowOf(holds, "TST-DG002")!.evidence, /anna-mbp has its record/);
    // This Mac started it and lost the record: nobody ends it by itself.
    assert.equal(rowOf(holds, "TST-DG003")!.evidence, "the run was left open on a done task; no Mac has its record");
    assert.equal(rowOf(holds, "TST-DG003")!.next, "release it to done here: only the run ends; no Mac ends it by itself");
    assert.equal(rowOf(holds, "TST-FA001")!.evidence, "its agent failed: provider refused the key");
    // The step of a gone hold is the one every read says (server/gone.ts): the forge is not read yet, so no release is proposed.
    assert.match(rowOf(holds, "TST-GN001")!.evidence, /^stopped on this Mac: its chat is not read yet; no merge of its own is confirmed \(its forge is not read yet\)/);
    assert.match(rowOf(holds, "TST-NR001")!.evidence, /^started on this Mac, which has no record of its agent/);
    assert.match(rowOf(holds, "TST-RD002")!.evidence, /^held by anna on anna-mbp; only that Mac knows whether its agent works/);
    assert.equal(rowOf(holds, "TST-WK001")!.host, HOST);
    assert.equal(dg1.revision, holdRevision(s.task("TST-DG001")!, "dangling"));

    // Only with the switch of runs left open on does Paseo Dash end it by itself: then it is automatic.
    writeFileSync(join(s.dashboard.dataDir, DANGLING_RELEASE_FILE), JSON.stringify({ version: 1, enabled: true }));
    const on = readHolds(s.ctx, {});
    assert.deepEqual([rowOf(on, "TST-DG001")!.automatic, rowOf(on, "TST-DG001")!.next], [true, "Paseo Dash ends the run on its next pass; the status stays done"]);
    assert.deepEqual([rowOf(on, "TST-DG002")!.automatic, rowOf(on, "TST-DG003")!.automatic], [false, false], "only a run this Mac has the record of");

    await s.settle();
    assert.equal(s.sync().journalEntries.length, journal, "no operation was recorded");
    assert.equal(sh(s.f.remote, "rev-parse", "main"), head, "the plan repository did not move");
    assert.equal(s.task("TST-DG001")!.run_ended, undefined);
    assert.match(readHolds(s.ctx, { space: "nope" }).error, /No single space matches «nope»/);
  } finally {
    s.stop();
  }
});

test("holds pages by HOLDS_PAGE and counts every hold", async () => {
  const s = await setup();
  try {
    s.f.external("ergo", (root) => {
      for (let i = 0; i < 23; i++) {
        const id = `TST-PG${String(i).padStart(3, "0")}`;
        writeFileSync(join(root, "tasks", `${id}-card.md`), card(id, "in_progress", `r-pg${i}`, "anna-mbp"));
      }
    });
    await s.sync().sync();
    const first = readHolds(s.ctx, {});
    assert.equal(first.total, 24, "the fixture's TST-RD002 too");
    assert.equal(first.counts.other_mac, 24);
    assert.equal(first.holds.length, 20);
    assert.equal(first.next_offset, 20);
    const second = readHolds(s.ctx, { offset: first.next_offset });
    assert.equal(second.holds.length, 4);
    assert.equal(second.next_offset, 0);
    assert.equal(new Set([...first.holds, ...second.holds].map((h) => h.id)).size, 24, "no hold twice");
  } finally {
    s.stop();
  }
});

test("release_tasks: each item as release_task, a stale revision refused without a write, the same key again says already", async () => {
  const s = await handPlan();
  try {
    const holds = readHolds(s.ctx, {});
    const rev = (id: string) => rowOf(holds, id)!.revision;
    const items = [
      { task: "TST-DG001", to: "done" as const, revision: rev("TST-DG001") },
      { task: "TST-GN001", to: "todo" as const, revision: rev("TST-GN001") },
      { task: "TST-RD002", to: "todo" as const, revision: rev("TST-RD002") },
      { task: "TST-WK001", to: "todo" as const, revision: "stale-revision-1" },
      { task: "TST-FX001", to: "todo" as const, revision: "whatever" },
    ];
    const check = readHolds(s.ctx, { items });
    assert.equal(check.error, "");
    assert.equal(check.releases, "3 cards: TST-DG001 stays done, its run ends; TST-GN001 in_progress → todo; TST-RD002 in_progress → todo");
    assert.match(check.refused, /^TST-WK001: TST-WK001 changed since holds read it \(now in_progress, live\); read holds again; TST-FX001: TST-FX001 is todo and has no live run/);
    assert.equal(check.agents, "no agent on this Mac is at work in them; those on anna-mbp stop once they sync; chats and workspaces stay");

    const answer = await releaseTasks(s.ctx, { items, key: "release-0001" });
    assert.deepEqual(answer.counts, { applied: 3, already: 0, refused: 2, unknown: 0 }, JSON.stringify(answer));
    assert.equal(answer.ok, false, "refusals are not hidden");
    assert.deepEqual(answer.items.map((i) => [i.id, i.result, i.before, i.after]), [
      ["TST-DG001", "applied", "done", "done"],
      ["TST-GN001", "applied", "in_progress", "todo"],
      ["TST-RD002", "applied", "in_progress", "todo"],
      ["", "refused", "", ""],
      ["", "refused", "", ""],
    ]);
    assert.equal(answer.items[2]!.agent, "its agent on anna-mbp stops once that machine syncs");
    const state = (id: string) => {
      const t = s.task(id) as Task;
      return [t.status, Boolean(t.run_ended)];
    };
    assert.deepEqual(state("TST-DG001"), ["done", true], "only the run ended");
    assert.deepEqual(state("TST-GN001"), ["todo", true]);
    assert.deepEqual(state("TST-RD002"), ["todo", true]);
    assert.deepEqual(state("TST-WK001"), ["in_progress", false], "a stale revision writes nothing");
    assert.equal(s.dashboard.runs!.runs.get("r-wk")!.activity, "working", "and stops no agent");

    await s.settle();
    const journal = s.sync().journalEntries.length;
    const again = await releaseTasks(s.ctx, { items, key: "release-0001" });
    assert.deepEqual(again.items.map((i) => i.result), ["already", "already", "already", "refused", "refused"]);
    assert.equal(s.sync().journalEntries.length, journal, "nothing journaled again");

    const reused = await releaseTasks(s.ctx, { items: [items[0]!], key: "release-0001" });
    assert.match(reused.error, /used for another batch/);
    assert.deepEqual(reused.items, []);

    // A new key with the revisions read before: those holds are gone, so each is refused, nothing written.
    const late = await releaseTasks(s.ctx, { items: [items[1]!], key: "release-0002" });
    assert.deepEqual(late.items.map((i) => [i.result, i.error]), [["refused", "TST-GN001 is todo and has no live run; nothing to release"]]);
  } finally {
    s.stop();
  }
});

test("release_tasks: a release queued while the plan syncs is unknown; the retry with the same key says already and writes nothing twice", async () => {
  const s = await handPlan();
  try {
    const items = [{ task: "TST-GN001", to: "todo" as const, revision: holdRevision(s.task("TST-GN001")!, "gone_unmerged") }];
    const queued = await releaseTasks({ ...s.ctx, writeWaitMs: 0 }, { items, key: "release-0003" });
    assert.deepEqual(queued.counts, { applied: 0, already: 0, refused: 0, unknown: 1 }, JSON.stringify(queued));
    assert.match(queued.error, /same key/);
    await s.settle();
    const journal = s.sync().journalEntries.length;
    const retry = await releaseTasks(s.ctx, { items, key: "release-0003" });
    assert.deepEqual(retry.items.map((i) => [i.result, i.after]), [["already", "todo"]], JSON.stringify(retry));
    assert.equal(s.sync().journalEntries.length, journal);
    assert.equal(s.task("TST-GN001")!.status, "todo");
  } finally {
    s.stop();
  }
});

test("release_tasks stops an agent at work on this Mac, as release_task does; its chat stays", async () => {
  const stopped: string[] = [];
  const s = await setup(undefined, { stopAgent: async (id) => (stopped.push(id), { ok: true, error: "" }) });
  try {
    const started = await startTask(s.ctx, { task: "TST-FX001", profile: "Review" });
    assert.equal(started.ok, true, started.error);
    const run = s.dashboard.runs!.byTask("TST-FX001")!;
    await settled(() => Boolean(run.agentId) && run.activity !== "launching");
    const row = rowOf(readHolds(s.ctx, {}), "TST-FX001")!;
    assert.equal(row.class, "live");
    const items = [{ task: "TST-FX001", to: "todo" as const, revision: row.revision }];
    assert.match(readHolds(s.ctx, { items }).agents, /^1 agent on this Mac stop/);
    const answer = await releaseTasks(s.ctx, { items, key: "release-0004" });
    assert.equal(answer.items[0]!.result, "applied", JSON.stringify(answer));
    assert.equal(answer.items[0]!.agent, "its agent on this Mac is stopped; its chat stays");
    assert.deepEqual(stopped, [run.agentId], "its agent, once");
    assert.equal(s.task("TST-FX001")!.status, "todo");
  } finally {
    s.stop();
  }
});

const PROFILE = { id: "p1", name: "Review", provider: "claude", model: "claude-haiku-5-5", modeId: "default" };

test("a gone hold: its closed chat is chat_closed; archived with its work merged it is gone_merged, proposed to done", async () => {
  const ID = "TST-AC001";
  const s = await reconcileSetup("off", { paseo: { profiles: [PROFILE] } });
  try {
    s.ctx.now = () => new Date();
    await s.card(ID, "status: todo\n", { acceptance: ["[x] Tests are green"] });
    const answer = await startTask(s.ctx, { task: ID, profile: "Review" });
    assert.equal(answer.ok, true, answer.error);
    const run = s.dashboard.runs!.byTask(ID)!;
    await settled(() => run.activity !== "launching");
    assert.equal((await handleTool(s.dashboard, run, "task_report", { handoff: "Done: all of it." })).ok, true);
    await s.settle();
    s.dashboard.tracker.stop();
    s.github.prs = [{ n: 46, state: "MERGED", checks: ["SUCCESS"], head: `fix/${ID.toLowerCase()}-work`, body: `Task: ${ID}`, mergedAt: new Date(Date.now() + 3_600_000).toISOString(), mergeSha: `5ba9e1d${"0".repeat(33)}` }];
    s.fake.agents.get(run.agentId!)!.status = "closed";
    s.dashboard.runs!.setActivity(run, "stopped", new Date().toISOString());
    await s.dashboard.chats.read();
    await reconcile(s.ctx, { task: ID });

    const closed = rowOf(readHolds(s.ctx, {}), ID)!;
    assert.deepEqual([closed.class, closed.to, closed.automatic], ["chat_closed", "", false]);
    assert.match(closed.next, /^continue its closed chat first/);

    s.fake.agents.get(run.agentId!)!.archivedAt = "2026-12-19T10:00:00Z";
    await s.dashboard.chats.read();
    const merged = rowOf(readHolds(s.ctx, {}), ID)!;
    assert.deepEqual([merged.class, merged.to, merged.automatic], ["gone_merged", "done", false], JSON.stringify(merged));
    assert.match(merged.evidence, /^stopped on this Mac: its chat is archived; .*#46/);
    // The class is part of the revision: a release planned from the read before is stale now.
    assert.notEqual(merged.revision, closed.revision);
    const stale = await releaseTasks(s.ctx, { items: [{ task: ID, to: "todo", revision: closed.revision }], key: "release-0005" });
    assert.match(stale.items[0]!.error, /changed since holds read it \(now in_progress, gone_merged\)/);
    assert.deepEqual([s.taskOf(ID).status, s.taskOf(ID).run_ended], ["in_progress", undefined], "nothing is released");
  } finally {
    s.stop();
  }
});
