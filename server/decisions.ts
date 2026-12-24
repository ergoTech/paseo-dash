import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { type Decision, type decisionsReadRpc, sameDecision } from "../shared/decisions.ts";
import { holdsTask, type Task } from "../shared/model.ts";
import type { Dashboard } from "./dashboard.ts";
import { localHost } from "./api/view.ts";
import { readOverview, reviewSince } from "./overview.ts";
import type { OwnerQueueHolder } from "./owner-queue-rpc.ts";

/**
 * The Decisions view's read (shared/decisions.ts): the overview's needs and the owner's queue file, put
 * together without losing or repeating one. It only reads.
 */

type Read = RpcOutput<typeof decisionsReadRpc>;

/** The most needs one read lists: the overview's own cap. */
const NEEDS_LIMIT = 200;

/** The task of a connected space with this id, with its space's key and the run that holds it. */
function find(dashboard: Dashboard, id: string): { space: string; task: Task } | undefined {
  if (!id) return undefined;
  for (const { record, sync } of dashboard.spaces.values()) {
    const entity = sync.plan.entities.get(id)?.entity;
    if (entity?.type === "task") return { space: record.key, task: entity };
  }
  return undefined;
}

const runOf = (task: Task | undefined) => (task && holdsTask(task) ? (task.run_id ?? "") : "");

export async function readDecisions(dashboard: Dashboard, holder: OwnerQueueHolder, { space }: RpcInput<typeof decisionsReadRpc>, host = localHost()): Promise<Read> {
  const overview = readOverview(dashboard, { space, limit: NEEDS_LIMIT }, host);
  const result: Read = {
    decisions: [],
    more: overview.counts.needs_you - overview.needs_you.length,
    other_spaces: 0,
    waiting: overview.queue,
    waiting_counts: { qa: overview.counts.qa, ci: overview.counts.ci, agent: overview.counts.agent },
    inbox: overview.counts.inbox,
    review: overview.counts.review,
    queue_reason: "",
    queue_read_at: "",
    error: overview.error,
  };
  if (overview.error) return result;

  result.decisions = overview.needs_you.map((need): Decision => {
    const task = find(dashboard, need.task)?.task;
    // A review to accept is listed with no time of its own: it has waited since the work reached review.
    // Not for a group or the merge list: its first card's time says nothing of the others.
    const one = need.kind !== "merge" && (need.cards?.length ?? 0) <= 1;
    const since = need.since || (one && task?.status === "review" ? reviewSince(task) : "");
    return { key: `need:${need.space}:${need.kind}:${need.task}`, task: need.task, run: runOf(task), space: need.space, need: { ...need, since }, queue: [] };
  });

  const queue = holder.get(dashboard);
  if (!queue) return result;
  await queue.whenRead();
  const view = queue.view();
  result.queue_reason = view.reason;
  result.queue_read_at = view.read_at;
  // The space asked for, as the overview matched it: by key or by name.
  const wanted = space?.trim() ? overview.spaces[0]?.key : undefined;
  for (const item of view.ready) {
    const found = find(dashboard, item.task);
    if (wanted && found && found.space !== wanted) {
      result.other_spaces += 1;
      continue;
    }
    const mine = { task: item.task, run: item.run, reason: item.why };
    const same = result.decisions.find((d) => sameDecision({ task: d.task, run: d.run, reason: d.need?.why ?? d.queue[0]?.why ?? "" }, mine));
    if (same) same.queue.push(item);
    else result.decisions.push({ key: `queue:${item.id}:${item.ready_at}`, task: item.task, run: item.run, space: found?.space ?? "", need: null, queue: [item] });
  }
  return result;
}
