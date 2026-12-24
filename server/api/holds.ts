import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { HOLD_CLASSES, type HoldClass, HOLDS_PAGE, type releaseTasksRpc, type tasksHoldsRpc } from "../../shared/api.ts";
import { openSubAgents } from "../../shared/chats.ts";
import { danglingRun, hasLiveRun, type Task } from "../../shared/model.ts";
import { danglingReleaseOn } from "../dangling-release.ts";
import type { Dashboard } from "../dashboard.ts";
import { goneStep } from "../gone.ts";
import { readJsonFile, writeJsonFile } from "../json-file.ts";
import { needOf, runActivity } from "../needs.ts";
import { opaqueId } from "../plan/ids.ts";
import { stoppedReading } from "../reconcile/stopped.ts";
import { ambiguousAgents } from "../runner/runner.ts";
import type { RunRecord } from "../runner/runs.ts";
import { stopUnresolved, stopWhy } from "../runner/stop.ts";
import type { Operation } from "../sync/ops.ts";
import type { ReadContext } from "./reads.ts";
import { resolveEntity, resolveSpaces, type SpaceEntry } from "./resolve.ts";
import { cut, localHost, localRun, tasksOf } from "./view.ts";
import { mayHaveAgent, ownerError, record, refusal, stopReleased, unidentifiedAgent, Unknown, type WriteContext } from "./writes.ts";

/**
 * Holds before a batch of releases (JOBBY-5SZHP; 06-god-mode.md, Holds and releasing them in a batch).
 *
 * `tasks.holds` is the dry run: every live run of the spaces, with its class, the evidence, the
 * release it proposes and whether Paseo Dash applies that release by itself. The class and the step of
 * a hold whose agent is gone come from server/gone.ts, the reading every other read takes them from;
 * this file only sorts them into classes. It writes nothing.
 *
 * `release_tasks` releases up to 25 of them, each the way release_task does (D23: the agent stops, its
 * chat and workspace stay). Each item carries the revision tasks.holds gave its hold, and the call an
 * idempotency key. A paired client can call any RPC, so the guards live here: before anything is
 * written the revision of every item is read again, and the operation names the run and the status
 * as read, so the plan refuses it if the card moved meanwhile. The key's checkpoint
 * (`hold-releases.json` on this Mac) is written before the plan is touched and after: a retry reports
 * what was delivered as `already` and writes only the rest.
 */

/** Checkpoints kept, newest last; older keys are forgotten (a retry comes within minutes). */
const KEEP = 50;
/** How long a line of evidence or a step may be in the dry run; the task read says them whole. */
const LINE = 200;
const STEP = 320;

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/**
 * A hold's revision: changes when its status, its run or its class does. With the class, work merged
 * after the dry run (gone_unmerged → gone_merged) makes the release read then stale.
 */
export function holdRevision(task: Pick<Task, "id" | "status" | "run_id" | "run_ended">, klass: HoldClass): string {
  return hash(`${task.id}|${task.status}|${task.run_id ?? ""}|${task.run_ended ?? ""}|${klass}`);
}

type Holds = RpcOutput<typeof tasksHoldsRpc>;
type HoldRow = Holds["holds"][number];
type To = HoldRow["to"];

/** Whether this Mac has the record of the run, as server/dangling-release.ts asks it before it ends one. */
function ownRecord(run: RunRecord | undefined, space: SpaceEntry, task: Task): run is RunRecord {
  return Boolean(run) && run!.space === space.record.key && run!.task === task.id;
}

/** One live run as its class, evidence and proposed release; pure but for the reads. */
export function classifyHold(dashboard: Dashboard, space: SpaceEntry, task: Task, host: string, now: number): HoldRow {
  const run = localRun(dashboard.runs, task);
  const row = (klass: HoldClass, evidence: string, to: To, next: string, automatic = false): HoldRow => ({
    id: task.id,
    title: task.title,
    status: task.status,
    class: klass,
    host: task.run_host ?? (run ? host : ""),
    since: run?.activityAt ?? task.run_started ?? "",
    evidence: cut(evidence.replace(/\s+/g, " ").trim(), LINE),
    to,
    next: cut(next, STEP),
    automatic,
    revision: holdRevision(task, klass),
  });

  if (danglingRun(task)) {
    const status = task.status as "done" | "canceled";
    const mine = ownRecord(run, space, task);
    // Automatic only while this Mac's switch is on: off, nothing ends it unless someone releases it.
    const auto = mine && danglingReleaseOn(dashboard.dataDir);
    const lost = !mine && (!task.run_host || task.run_host === host);
    const record = mine ? "this Mac has its record" : lost ? "no Mac has its record" : `${task.run_host} has its record`;
    const step = auto
      ? `Paseo Dash ends the run on its next pass; the status stays ${status}`
      : mine
        ? `release it to ${status}: only the run ends; Paseo Dash does it by itself once Settings → Runs left open is on`
        : lost
          ? `release it to ${status} here: only the run ends; no Mac ends it by itself`
          : `release it to ${status}: only the run ends; ${task.run_host} does it by itself while its switch is on`;
    const agent = mayHaveAgent(run) ? "; an agent of its start may be at work: check Paseo" : "";
    return row("dangling", `the run was left open on a ${status} task; ${record}${agent}`, status, step, auto);
  }
  if (!run && task.run_host && task.run_host !== host) {
    return row("other_mac", `held by ${task.run_by ?? "someone"} on ${task.run_host}; only that Mac knows whether its agent works`, "", `ask on ${task.run_host}; a release here ends the hold, and its agent stops once that Mac syncs (not on a release to done)`);
  }
  // An unclear start (runner.ts): pending while this Mac still reads for it, a person's once it shows as
  // failed. Neither proposes a release.
  if (run?.attempts.at(-1)?.unclear) {
    const final = run.activity === "failed";
    return row(
      final ? "failed" : "live",
      `its start may have made an agent: ${run.error ?? "no error said"}`,
      "",
      final ? "look in Paseo for a chat of this task; release it only once none is at work" : "wait: this Mac looks again after each sync; release it only once Paseo shows no chat of it at work",
    );
  }
  if (run?.activity === "failed") {
    return row("failed", `its agent failed: ${run.error ?? "no error said"}`, "todo", "read the error; continue its chat if it can go on, else release it to todo to start it again");
  }
  const chat = dashboard.chats.of(run);
  const step = goneStep(dashboard, task, host, now);
  if (step) {
    if (chat?.state === "closed") return row("chat_closed", step.why, "", step.next);
    if (step.merged.length) return row("gone_merged", step.why, step.evidence === "release" ? "done" : "", step.next);
    // Nothing merged: to todo only once the forge was read and showed no work of it standing.
    const unread = !stoppedReading(dashboard, task, host);
    return row("gone_unmerged", step.why, step.evidence === "release" && !unread ? "todo" : "", step.next);
  }
  const need = needOf(dashboard, task, host, now);
  const activity = runActivity(dashboard, task, host);
  if (activity === "stopped" && !(chat && openSubAgents(chat).length)) {
    // Stopped, but not read as gone: a review waiting for its own PR/MR, a tracked checkout on the trunk.
    const seen = dashboard.prs.seen.get(task.id);
    const merged = Boolean(seen && seen.run_id === task.run_id && seen.state === "merged");
    const klass: HoldClass = chat?.state === "closed" ? "chat_closed" : merged ? "gone_merged" : "gone_unmerged";
    return row(klass, need?.why ?? "its agent stopped", "", need?.next ?? "");
  }
  return row("live", need?.why ?? `its agent is ${activity}`, "", need?.next ?? "nothing: its agent is at work");
}

const ORDER = new Map(HOLD_CLASSES.map((c, i) => [c, i]));

export function readHolds(ctx: ReadContext, input: RpcInput<typeof tasksHoldsRpc>): Holds {
  const counts = Object.fromEntries(HOLD_CLASSES.map((c) => [c, 0])) as Holds["counts"];
  const empty = (error: string): Holds => ({ counts, total: 0, holds: [], next_offset: 0, releases: "", refused: "", agents: "", error });
  const owner = ownerError(ctx);
  if (owner) return empty(owner);
  const spaces = resolveSpaces(ctx.dashboard, input.space);
  if (!spaces.ok) return empty(spaces.error);
  const host = ctx.host ?? localHost();
  const now = (ctx.now ?? (() => new Date()))().getTime();
  const rows: HoldRow[] = [];
  for (const space of spaces.value) {
    for (const task of tasksOf(space.sync.plan)) {
      if (!hasLiveRun(task)) continue;
      const row = classifyHold(ctx.dashboard, space, task, host, now);
      counts[row.class] += 1;
      rows.push(row);
    }
  }
  // By class as HOLD_CLASSES lists them, the oldest first, then by id: the same order on every page.
  rows.sort((a, b) => ORDER.get(a.class)! - ORDER.get(b.class)! || (a.since || "~").localeCompare(b.since || "~") || a.id.localeCompare(b.id));
  const offset = input.offset ?? 0;
  const holds = rows.slice(offset, offset + HOLDS_PAGE);
  const back = input.items ? readBack(ctx, input.items) : { releases: "", refused: "", agents: "" };
  return { counts, total: rows.length, holds, next_offset: offset + HOLDS_PAGE < rows.length ? offset + HOLDS_PAGE : 0, ...back, error: "" };
}

// ---------------------------------------------------------------- release_tasks

type Item = RpcInput<typeof releaseTasksRpc>["items"][number];

/** An item resolved: the task with its live run and the space it is in, or why it is refused. */
type Planned = { asked: string; task: Task; space: SpaceEntry } | { asked: string; error: string };

function planItems(ctx: ReadContext, items: Item[]): Planned[] {
  const spaces = [...ctx.dashboard.spaces.values()];
  const host = ctx.host ?? localHost();
  const now = (ctx.now ?? (() => new Date()))().getTime();
  const seen = new Set<string>();
  return items.map((item): Planned => {
    // A batch names tasks by id or exact title: a search's guess is never written to.
    const found = resolveEntity(spaces, "task", item.task);
    if (!found.ok) return { asked: item.task, error: found.error };
    const task = found.value.entity as Task;
    if (seen.has(task.id)) return { asked: item.task, error: `${task.id} is named twice in this batch` };
    seen.add(task.id);
    if (!hasLiveRun(task)) return { asked: item.task, error: `${task.id} is ${task.status} and has no live run; nothing to release` };
    // The hold as it reads now, class included: a revision of anything else is stale.
    const hold = classifyHold(ctx.dashboard, found.value.space, task, host, now);
    if (hold.revision !== item.revision) return { asked: item.task, error: `${task.id} changed since holds read it (now ${task.status}, ${hold.class}); read holds again` };
    return { asked: item.task, task, space: found.value.space };
  });
}

/** What a release does to the card, as the read-back says it. */
const change = (task: Task, to: Item["to"]) => (task.status === to ? `${task.id} stays ${to}, its run ends` : `${task.id} ${task.status} → ${to}`);

/** The read-back of release_tasks (the `items` of tasks.holds): what it would release and refuse, and the agents. */
export function readBack(ctx: ReadContext, items: Item[]): Pick<Holds, "releases" | "refused" | "agents"> {
  const planned = planItems(ctx, items);
  const host = ctx.host ?? localHost();
  const releases: string[] = [];
  const refused: string[] = [];
  let here = 0;
  let unclear = 0;
  const elsewhere = new Set<string>();
  planned.forEach((p, index) => {
    if ("error" in p) {
      refused.push(`${p.asked}: ${p.error}`);
      return;
    }
    const to = items[index]!.to;
    releases.push(change(p.task, to));
    const run = localRun(ctx.dashboard.runs, p.task);
    if (run?.agentId && run.activity !== "stopped") here += 1;
    else if (mayHaveAgent(run)) unclear += 1;
    else if (!run && p.task.run_host && p.task.run_host !== host && to !== "done") elsewhere.add(p.task.run_host);
  });
  const agents = [
    here ? `${here} agent${here > 1 ? "s" : ""} on this Mac stop` : unclear ? "" : "no agent on this Mac is at work in them",
    unclear ? `${unclear} start${unclear > 1 ? "s" : ""} may have made an agent: look in Paseo` : "",
    elsewhere.size ? `those on ${[...elsewhere].sort().join(", ")} stop once they sync` : "",
    "chats and workspaces stay",
  ].filter(Boolean);
  // The count first: a long list is cut, and the user still hears how many cards the yes covers.
  const listed = releases.length ? `${releases.length} card${releases.length > 1 ? "s" : ""}: ${releases.join("; ")}` : "none";
  return { releases: cut(listed, 200), refused: cut(refused.join("; ") || "none", 200), agents: cut(agents.join("; "), 200) };
}

const checkpointItem = z.object({
  /** "" for an item refused before it named a task. */
  id: z.string(),
  run_id: z.string(),
  /** The status as read when the batch was first accepted: the release expects it. */
  status: z.string(),
  to: z.enum(["todo", "canceled", "done"]),
  result: z.enum(["pending", "applied", "already", "refused", "unknown"]),
  agent: z.string().optional(),
  /** The run may have had an agent this Mac does not know, as first read: a retry says so too. */
  unidentified: z.boolean().optional(),
  /** The several agents Paseo listed for the run, as last seen: a later failed read drops them from it. */
  several: z.string().optional(),
  /** The status once the run ended, when someone else's release ended it. */
  after: z.string().optional(),
  error: z.string().optional(),
});

type CheckpointItem = z.output<typeof checkpointItem>;

const checkpoint = z.object({
  key: z.string(),
  /** The request's own hash: a key used again for another request is refused. */
  request: z.string(),
  at: z.string(),
  items: z.array(checkpointItem),
});
type Checkpoint = z.output<typeof checkpoint>;

const fileSchema = z.object({ version: z.literal(1), batches: z.array(checkpoint) });

/** The checkpoints of release_tasks on this Mac (`plugin-data/dashboard/hold-releases.json`, 0600). */
export class HoldReleaseStore {
  private readonly path: string;
  private batches: Checkpoint[];

  constructor(dataDir: string) {
    this.path = join(dataDir, "hold-releases.json");
    this.batches = readJsonFile(this.path, fileSchema, () => ({ version: 1 as const, batches: [] })).value.batches;
  }

  get(key: string): Checkpoint | undefined {
    return this.batches.find((b) => b.key === key);
  }

  put(batch: Checkpoint): void {
    this.batches = [...this.batches.filter((b) => b.key !== batch.key), batch].slice(-KEEP);
    writeJsonFile(this.path, { version: 1, batches: this.batches });
  }
}

type Release = RpcOutput<typeof releaseTasksRpc>;
type ReleaseItem = Release["items"][number];

/** The task as the plan has it now, by id, and its space. */
function current(dashboard: Dashboard, id: string): { task: Task; space: SpaceEntry } | undefined {
  for (const space of dashboard.spaces.values()) {
    const entity = space.sync.plan.entities.get(id)?.entity;
    if (entity?.type === "task") return { task: entity, space };
  }
  return undefined;
}

/** Keeps the several agents the run names now. */
function noteSeveral(item: CheckpointItem, run: RunRecord | undefined): void {
  const now = run && !run.agentId ? ambiguousAgents(run) : "";
  if (now) item.several = now;
}

/** The run with the agents seen for it before, so a warning made from it still names them. */
function withSeveral(item: CheckpointItem, run: RunRecord | undefined): RunRecord | undefined {
  if (!run || run.agentId || !item.several || ambiguousAgents(run)) return run;
  return { ...run, error: `Paseo lists agents of this run (${item.several})` };
}

/**
 * The agent line of an item whose release is not applied (queued, or refused), written anew on every
 * answer from the run the item named, never a successor: what an earlier answer said may no longer
 * hold. Nothing was released, so it claims no stop, and a known agent is not to be stopped by hand.
 */
function warnUnapplied(dashboard: Dashboard, item: CheckpointItem): void {
  if (!item.run_id) return;
  const run = dashboard.runs?.runs.get(item.run_id);
  item.unidentified ||= mayHaveAgent(run);
  delete item.agent;
  const refused = item.result === "refused";
  const release = `this release ${refused ? "was refused" : "is not applied yet"}, so it has stopped none`;
  // A stop of this run's agent that nothing confirmed, said apart from the release; once a newer run holds
  // that agent it is that run's to show.
  if (run?.agentId && stopUnresolved(run) && dashboard.runs?.byAgent(run.agentId) === run) {
    item.agent = `its agent could not be stopped: the stop of ${run.agentId} is not confirmed (${stopWhy(run)}), so it may still be at work; check that chat. Separately, ${release}`;
    return;
  }
  if (!item.unidentified) return;
  noteSeveral(item, run);
  if (run?.agentId) {
    item.agent = `its agent is identified on this Mac now; ${release}`;
    return;
  }
  const task = current(dashboard, item.id)?.task;
  if (refused && task && hasLiveRun(task)) {
    // The chats of a task still held may be its holder's: look, but nothing here says to stop one.
    const listed = item.several ? `: Paseo listed several for this run (${item.several})` : "";
    item.agent = `its agent could not be identified${listed}; this release was refused, so it stopped none, and one or more may be at work. A run still holds the task: check Paseo for chats of this task before stopping any`;
  } else if (refused && !item.several) {
    item.agent = unidentifiedAgent(undefined);
  } else {
    // Queued, it may still land; refused with no run holding the task, what is at work there is left over.
    item.agent = unidentifiedAgent(withSeveral(item, run));
  }
}

export async function releaseTasks(ctx: WriteContext, input: RpcInput<typeof releaseTasksRpc>): Promise<Release> {
  const counts = { applied: 0, already: 0, refused: 0, unknown: 0 };
  const fail = (error: string): Release => ({ ok: false, key: input.key, counts, items: [], error });
  const owner = ownerError(ctx);
  if (owner) return fail(owner);
  const store = ctx.dashboard.holdReleases;
  if (!store) return fail("Paseo Dash has not started on this Mac yet; try again in a moment. Nothing was changed.");
  const request = hash(JSON.stringify(input.items.map((i) => [i.task.trim(), i.to, i.revision.trim()])));
  const earlier = store.get(input.key);
  if (earlier && earlier.request !== request) return fail(`The key ${input.key} was used for another batch; a new batch takes a new key. Nothing was changed.`);
  const now = (ctx.now ?? (() => new Date()))();

  // Items this call delivered: a retry says `already` for what an earlier call with the key did.
  const retried = new Set<number>();
  let batch: Checkpoint;
  if (earlier) {
    batch = earlier;
    batch.items.forEach((item, index) => {
      if (item.result === "applied" || item.result === "already") retried.add(index);
    });
  } else {
    // First call with this key: each item's revision is checked now, before anything is written.
    const planned = planItems(ctx, input.items);
    batch = {
      key: input.key,
      request,
      at: now.toISOString(),
      items: planned.map((p, index) =>
        "error" in p
          ? { id: "", run_id: "", status: "", to: input.items[index]!.to, result: "refused" as const, error: p.error }
          : { id: p.task.id, run_id: p.task.run_id!, status: p.task.status, to: input.items[index]!.to, result: "pending" as const, unidentified: mayHaveAgent(localRun(ctx.dashboard.runs, p.task)) },
      ),
    };
    for (const item of batch.items) noteSeveral(item, ctx.dashboard.runs?.runs.get(item.run_id));
    // Durable before the plan is touched: a timeout after this point is recovered by the key.
    store.put(batch);
  }

  const stops: Promise<void>[] = [];
  // Per space, the items still to deliver: releases that name the run and the status as first read.
  const bySpace = new Map<SpaceEntry, { index: number; op: Operation; run: RunRecord | undefined; task: Task }[]>();
  batch.items.forEach((item, index) => {
    if (item.result !== "pending" && item.result !== "unknown") return;
    const found = current(ctx.dashboard, item.id);
    if (!found) {
      item.result = "refused";
      item.error = `${item.id} is no longer in the plan`;
      return;
    }
    const { task, space } = found;
    if (task.run_id === item.run_id && task.run_ended) {
      // Ended since: this key's queued release landed, or someone released it. The run is over, so its
      // agent stops all the same (D23): a queued release to done is not stopped by another sync.
      item.result = "already";
      item.after = task.status;
      delete item.error;
      stops.push(stopReleased(ctx, task, withSeveral(item, ctx.dashboard.runs?.runs.get(item.run_id)), item.to, item.unidentified).then((agent) => void (item.agent = agent)));
      return;
    }
    if (task.run_id !== item.run_id || task.status !== item.status) {
      item.result = "refused";
      item.error = `${task.id} changed since holds read it (now ${task.status}${task.run_id !== item.run_id ? ", another run" : ""}); it was left as it is`;
      return;
    }
    const op: Operation = { op_id: opaqueId("op"), kind: "release", id: task.id, run_id: item.run_id, to: item.to, at: now.toISOString(), expect_status: task.status };
    const list = bySpace.get(space) ?? [];
    list.push({ index, op, run: localRun(ctx.dashboard.runs, task), task });
    bySpace.set(space, list);
  });

  for (const [space, list] of bySpace) {
    try {
      const outcomes = await record(ctx, space, list.map((l) => l.op));
      for (const { index, op, run, task } of list) {
        const item = batch.items[index]!;
        const outcome = outcomes.get(op.op_id);
        const reason = refusal(outcome);
        if (outcome?.status === "already") {
          item.result = "already";
          const status = current(ctx.dashboard, item.id)?.task.status;
          if (status) item.after = status;
          stops.push(stopReleased(ctx, task, withSeveral(item, ctx.dashboard.runs?.runs.get(item.run_id)), item.to, item.unidentified).then((agent) => void (item.agent = agent)));
        } else if (reason && outcome) {
          item.result = "refused";
          item.error = `${reason}; it was left as it is`;
        } else if (reason) {
          item.result = "unknown";
          item.error = reason;
        } else {
          item.result = "applied";
          delete item.error;
          // The same stop as release_task's, all at once: each is bounded, so the batch waits once.
          stops.push(stopReleased(ctx, task, withSeveral(item, run), item.to, item.unidentified).then((agent) => void (item.agent = agent)));
        }
      }
    } catch (failure) {
      if (!(failure instanceof Unknown)) throw failure;
      for (const { index } of list) {
        batch.items[index]!.result = "unknown";
        batch.items[index]!.error = failure.message;
      }
    }
  }
  await Promise.all(stops);
  for (const item of batch.items) if (item.result === "unknown" || item.result === "refused") warnUnapplied(ctx.dashboard, item);
  store.put(batch);

  const items = batch.items.map((item, index): ReleaseItem => {
    const result = retried.has(index) ? "already" : item.result === "pending" ? "unknown" : item.result;
    counts[result] += 1;
    const done = result === "applied" || result === "already";
    return {
      task: input.items[index]!.task,
      id: item.id,
      result,
      before: item.status,
      after: done ? (item.after ?? item.to) : item.status,
      agent: item.agent ?? "",
      error: item.error ?? "",
    };
  });
  return {
    ok: counts.refused === 0 && counts.unknown === 0,
    key: input.key,
    counts,
    items,
    error: counts.unknown ? "Some releases are queued while the plan syncs: call release_tasks again with the same key and items; nothing is released twice." : "",
  };
}
