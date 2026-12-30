import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { Milestone, Task } from "../shared/model.ts";
import { type Actor, LIVE_LIMIT, type LiveExtents, NEEDS_KINDS, QUEUE_ACTORS, type overviewRpc } from "../shared/overview.ts";
import type { Dashboard } from "./dashboard.ts";
import { closed, holdsTask } from "../shared/model.ts";
import { isOpenPr, isPartial, partialText } from "./tracker/card-prs.ts";
import { blockers, localHost, localRun, milestoneOf, prText, tasksOf } from "./api/view.ts";
import type { SpaceSync } from "./sync/space-sync.ts";
import { planProblems } from "./plan/load.ts";
import { unreadCount } from "./events.ts";
import { flat, needOf, partialNext, prLinks, runActivity, shownActor, SYNC_NEXT, waitState } from "./needs.ts";
import { cardLabel, pendingRuns, qaNeed, type QaRun } from "./qa-cards.ts";
import { runStep } from "./reconcile/steps.ts";
import { reconcileNeeds } from "./reconcile/needs.ts";
import { stoppedReading } from "./reconcile/stopped.ts";
import { goneMode, isAbandoned } from "./gone.ts";
import { classifyHold } from "./api/holds.ts";
import { planHolds } from "./reconcile/plan-gate.ts";
import type { Plan } from "./plan/load.ts";

type Overview = RpcOutput<typeof overviewRpc>;

/** The Live tab's read (shared/overview.ts, ui.live). */
export function readLive(dashboard: Dashboard, { space, more }: { space?: string; more?: LiveExtents }, host = localHost()): Overview {
  return readOverview(dashboard, { space, limit: LIVE_LIMIT }, host, more);
}

/** The activities Working lists with this Mac's agent-gone switch on (server/gone.ts). */
const AT_WORK: readonly string[] = ["launching", "working", "waiting"];

/** Whether the card's plan names a decision or a manual step still open (reconcile/plan-gate.ts). */
function waitsForPerson(plan: Plan, task: Task): boolean {
  const loaded = plan.entities.get(task.id);
  return !loaded || planHolds(plan, task, loaded, { asRun: true }).some((hold) => hold.code === "decision" || hold.code === "manual");
}

/** Lists are excerpts unless a screen asks for more; `counts` carries the totals. */
const LIST_LIMIT = 10;

function syncedText(sync: SpaceSync): string {
  const { error, pending, lastFetchOk } = sync.state;
  if (error) return `not synced: ${error}${pending ? `; ${pending} change${pending === 1 ? "" : "s"} pending` : ""}`;
  if (pending) return `not synced: ${pending} change${pending === 1 ? "" : "s"} pending`;
  return lastFetchOk ? `synced at ${lastFetchOk}` : "not synced yet";
}

/**
 * When a task in review started to wait: its run's move to review, else the run's start. A date from
 * before the run (a claim by an older version that did not clear it) is an earlier run's.
 */
export function reviewSince(task: { run_review_at?: string; run_started?: string }): string {
  const started = task.run_started ?? "";
  return task.run_review_at && task.run_review_at >= started ? task.run_review_at : started;
}

const FORGE_UNREAD = "forge not read: may be out of date";

/** Whether the forge could not be asked about this run on the last check. */
function forgeUnread(dashboard: Dashboard, task: Task): boolean {
  return Boolean(task.run_id) && dashboard.prs.unread.get(task.id) === task.run_id;
}

/** A review row's PR/MR, saying so when the forge could not be asked about it on the last check. */
function reviewPr(dashboard: Dashboard, task: Task): string {
  const text = prText(dashboard.prs.seen.get(task.id), task);
  return forgeUnread(dashboard, task) ? [text, FORGE_UNREAD].filter(Boolean).join(" · ") : text;
}

/** Earlier first; an unknown time after the known ones. */
function oldest(a: string, b: string): number {
  if (a === b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  return a < b ? -1 : 1;
}

/** Who is responsible for a queued item, in words: for QA's, the testers its cards' QA cards name. */
function whoOf(by: Exclude<Actor, "owner">, tasks: (Task | undefined)[]): string {
  if (by === "CI") return "CI";
  if (by === "deploy") return "whoever deploys";
  if (by === "agent") return "an agent, none assigned";
  const testers = [...new Set(tasks.flatMap((task) => pendingRuns(task?.qa_cards).flatMap((run) => (run.card.tester ? [run.card.tester] : []))))];
  return testers.length ? testers.join(", ") : "QA, nobody named";
}

type Item = Overview["needs_you"][number];
/** One thing a read has to say of a card, before the card's one item is chosen. */
interface Found {
  item: Item;
  by: Actor;
  /** Whether the item's `why` shows a fact read from the forge (needs.ts Need.forge). */
  forge: boolean;
}

/**
 * The one item of a card several reads have something for: the first that is the user's, else the
 * first. No decision of the user's is lost to another read: each other one of theirs is named in the
 * item's `next`, and every link comes along. What others do next waits behind it.
 */
function oneItem(found: Found[]): Found {
  const chosen = found.find((f) => f.by === "owner") ?? found[0]!;
  const item = { ...chosen.item };
  for (const other of found) {
    if (other === chosen) continue;
    const row = item.cards?.find((card) => card.task === item.task);
    const extra = other.item.cards?.find((card) => card.task === item.task);
    if (extra && row) {
      const links = [...row.links, ...extra.links.filter((link) => !row.links.some((own) => own.url === link.url))];
      item.cards = item.cards!.map((card) => (card === row ? { ...card, links } : card));
    } else if (extra) item.cards = [...(item.cards ?? []), extra];
    // A step the item's own already says whole (a gone run's QA step) is not said a second time.
    const named = other.item.kind === "qa" && item.next.includes(other.item.next);
    if (other.by === "owner" && !named && !item.why.includes(other.item.why)) item.next = `${item.next}; also: ${other.item.why}`;
  }
  return { item, by: chosen.by, forge: chosen.forge };
}

/** A short queue that still shows each actor that has work: one of each in turn, in the queue's order. */
function excerpt(queue: Overview["queue"], cap: number): Overview["queue"] {
  const turns = QUEUE_ACTORS.map((by) => queue.filter((item) => item.by === by));
  const taken = new Set<Overview["queue"][number]>();
  for (let i = 0; taken.size < Math.min(cap, queue.length); i++) {
    for (const own of turns) if (own[i] && taken.size < cap) taken.add(own[i]!);
  }
  return queue.filter((item) => taken.has(item));
}

/**
 * What is going on across the plan. Agent activity (needs_you, running) is known for this machine's
 * runs; another machine's live run is listed as working on its host. `host` is this machine's name as
 * runs record it (tests name one). `more` extends single lists past `limit` (the Live tab).
 */
export function readOverview(dashboard: Dashboard, { space, limit }: RpcInput<typeof overviewRpc>, host = localHost(), more: LiveExtents = {}): Overview {
  const empty: Overview = {
    needs_you: [],
    abandoned: [],
    queue: [],
    running: [],
    review: [],
    counts: { needs_you: 0, abandoned: 0, qa: 0, ci: 0, agent: 0, running: 0, review: 0, inbox: 0, events: 0 },
    events_latest: 0,
    milestones: [],
    spaces: [],
    error: "",
  };
  if (!dashboard.owner && dashboard.ownerReason) return { ...empty, error: dashboard.ownerReason };
  const wanted = space?.trim().toLowerCase();
  const chosen = [...dashboard.spaces.values()].filter(
    ({ record }) => !wanted || record.key.toLowerCase() === wanted || record.name.toLowerCase() === wanted,
  );
  if (wanted && chosen.length === 0) {
    const known = [...dashboard.spaces.values()].map(({ record }) => `${record.name} (${record.key})`).join(", ");
    return { ...empty, error: `No space matches «${space!.trim()}»${known ? `; spaces: ${known}` : ": no space is connected yet"}.` };
  }

  const result = empty;
  // This Mac's switch, read once for the whole read: every item below says the same.
  const mode = goneMode(dashboard.dataDir);
  /** When each item started to wait, to order items of one kind; empty sorts first. */
  const since = new Map<Overview["needs_you"][number], string>();
  const put = (item: Item, by: Actor, tasks: (Task | undefined)[]) => {
    if (by === "owner") result.needs_you.push(item);
    else result.queue.push({ ...item, by, who: whoOf(by, tasks) });
    since.set(by === "owner" ? item : result.queue.at(-1)!, item.since);
  };
  for (const entry of chosen) {
    const { record, sync } = entry;
    const plan = sync.plan;
    const tasks = tasksOf(plan);
    const key = record.key;
    const byId = new Map(tasks.map((task) => [task.id, task]));
    // What the reads below have to say, by card: each card gets one item.
    const found = new Map<string, Found[]>();
    // Cards whose run its agent left behind; listed apart unless another read has something to say.
    const left = new Set<string>();
    const need = (item: Omit<Item, "since">, at = "", by: Actor = "owner", forge = false) => {
      const list = found.get(item.task) ?? [];
      list.push({ item: { ...item, since: at }, by, forge });
      found.set(item.task, list);
    };
    result.counts.inbox += tasks.filter((t) => t.status === "inbox").length;
    // Plan changes of this machine that cannot reach the plan repository. A failed fetch alone (a
    // network drop) heals on the next tick and is not listed; conflicts are counted under `spaces`.
    if (sync.state.error && sync.state.pending > 0) {
      const n = sync.state.pending;
      put({ task: "", title: record.name, why: `${n} change${n === 1 ? "" : "s"} not pushed: ${flat(sync.state.error)}`, next: SYNC_NEXT, chat_id: "", kind: "sync", space: key, since: "" }, "owner", []);
    }
    for (const task of tasks.filter(holdsTask)) {
      const run = localRun(dashboard.runs, task);
      const needed = needOf(dashboard, task, host, Date.now(), mode);
      const chat = dashboard.chats.of(run);
      // A chat that is gone has nothing to open.
      const own = chat?.state === "gone" ? "" : (run?.agentId ?? "");
      if (needed) {
        const held = dashboard.reconciler.heldRun(entry, task, needed);
        // Work found for a gone agent's card names its own step: the rule's hold on the claim would hide it.
        const gone = stoppedReading(dashboard, task, host);
        // A `qa` wait names its QA cards, in a reconciled project and outside one.
        const source = needed.kind === "qa" ? "Trello, as last recorded" : "the forges, as last read";
        const cards = needed.links ? [{ task: task.id, title: task.title, note: needed.why, source, links: needed.links }] : held?.cards;
        // A hold read by its evidence (server/gone.ts) says its own step and actor, like a gone run's own step.
        const mine = Boolean(needed.gone) || (gone && needed.next === gone.next);
        const by = (mine ? undefined : held?.by) ?? needed.by ?? "owner";
        const item = { task: task.id, title: task.title, why: needed.why, next: mine ? needed.next : (held?.next ?? needed.next), chat_id: needed.chatId ?? own, kind: needed.kind, space: key, ...(cards ? { cards } : {}), ...(chat ? { chat } : {}), ...(needed.gone ? { gone: needed.gone } : {}) };
        // No agent can take a card a run holds: what is an agent's to do there, the user starts.
        need(item, needed.since, shownActor(by), needed.forge);
        // Work in review waits for acceptance, and an open decision or manual step for a person.
        if (needed.kind === "gone" && needed.gone && task.status === "in_progress" && isAbandoned(needed.gone, chat?.state, Boolean(gone)) && !waitsForPerson(plan, task)) left.add(task.id);
      }
      if (task.status !== "in_progress") continue;
      const wait = waitState(dashboard, task, host, Date.now(), mode);
      const activity = runActivity(dashboard, task, host);
      // With the switch on, Working lists agents at work or waiting only: a stopped or failed one, and one
      // this Mac has no record of, is in Needs you.
      if (mode !== "on" || AT_WORK.includes(activity)) {
        result.running.push({ task: task.id, title: task.title, activity, state: wait.state, host: task.run_host ?? "", chat_id: own, since: task.run_started ?? "" });
      }
      if (!needed && wait.state === "waiting_for_ci") {
        // A manual job runs when a person starts it: waiting for it changes nothing.
        const manual = run && dashboard.waits.facts.get(run.run_id)?.checks === "waiting";
        const next = manual ? "run the manual job of its PR/MR's checks" : "wait for the checks; its agent goes on by itself or is asked in its chat";
        need({ task: task.id, title: task.title, why: wait.note, next, chat_id: own, kind: "ci", space: key }, task.run_started ?? "", manual ? "owner" : "CI");
      }
    }
    for (const task of tasks) {
      const qa = qaNeed(task);
      if (!qa) continue;
      const links = qa.cards.map(({ card }: QaRun) => ({ label: cardLabel(card), url: card.url }));
      const step = runStep(qa.cards);
      const by = step.next_by === "QA" || step.next_by === "agent" ? step.next_by : "owner";
      const cards = [{ task: task.id, title: task.title, note: flat(qa.why), source: "Trello, as last recorded", links }];
      need({ task: task.id, title: task.title, why: flat(qa.why), next: step.next, chat_id: "", kind: "qa", space: key, cards }, "", by);
    }
    // A card no run holds any more, with part of its PR/MRs merged and part still open.
    for (const task of tasks) {
      if (holdsTask(task) || closed(task)) continue;
      const reading = dashboard.cards.latest(entry, task);
      if (!reading || !isPartial(reading)) continue;
      const why = flat(partialText(reading));
      const cards = [{ task: task.id, title: task.title, note: why, source: "the forges, as last read", links: prLinks(reading) }];
      need({ task: task.id, title: task.title, why, next: partialNext(reading), chat_id: "", kind: "partial", space: key, cards }, "", "owner", true);
    }
    // The merge list and the groups are items of their own; a card with its own item is in no group.
    const shared = reconcileNeeds(dashboard, entry, new Set(found.keys()));
    const merging = shared.find((item) => item.kind === "merge");
    const rows = new Set(merging?.cards?.flatMap((card) => card.links.map((link) => link.url)));
    const listedForMerge = new Set(merging?.cards?.flatMap((card) => [card.task, ...(card.also ?? [])]));
    for (const [id, list] of found) {
      const task = byId.get(id)!;
      const [only] = list;
      if (list.length === 1 && listedForMerge.has(id)) {
        // The list already says the one step: its checks running, or a runless card's open PR/MRs to merge.
        if (only!.item.kind === "ci" && (only!.by === "CI" || merging!.by === "owner")) continue;
        const open = holdsTask(task) ? [] : (dashboard.cardPrsOf(task)?.prs ?? dashboard.cards.latest(entry, task)?.prs ?? []).filter(isOpenPr);
        if (only!.item.kind === "partial" && merging!.by === "owner" && open.length && open.every((pr) => rows.has(pr.url))) continue;
      }
      const one = oneItem(list);
      if (one.forge && forgeUnread(dashboard, task)) one.item.why = `${one.item.why} · ${FORGE_UNREAD}`;
      if (left.has(id) && list.length === 1 && one.by === "owner") {
        const merged = Boolean(stoppedReading(dashboard, task, host)?.landed.length) || dashboard.prs.seen.get(id)?.state === "merged";
        const open = plan.entities.get(id)!.acceptance.filter((line) => !line.done).length;
        result.abandoned.push({ ...one.item, revision: classifyHold(dashboard, entry, task, host, Date.now()).revision, merged, open_lines: open });
        continue;
      }
      put(one.item, one.by, [task]);
    }
    for (const { by, ...item } of shared) put({ ...item, chat_id: "", space: key, since: "" }, by, (item.cards ?? []).map((card) => byId.get(card.task)));
    const review = tasks.filter((t) => t.status === "review");
    result.counts.review += review.length;
    result.review.push(...review.map((t) => ({ task: t.id, title: t.title, pr: reviewPr(dashboard, t), since: reviewSince(t) })));
    const milestones = [...plan.entities.values()]
      .map((l) => l.entity)
      .filter((e): e is Milestone => e.type === "milestone" && e.status !== "done" && e.status !== "canceled");
    for (const milestone of milestones) {
      // Drafts are not accepted work yet, and canceled work will not be done: neither counts.
      const own = tasks.filter((t) => t.status !== "canceled" && t.status !== "inbox" && milestoneOf(plan, t) === milestone.id);
      result.milestones.push({
        id: milestone.id,
        title: milestone.title,
        due: milestone.due ?? "",
        done: own.filter((t) => t.status === "done").length,
        total: own.length,
        blocked: own.filter((t) => t.status === "todo" && blockers(plan, t).length > 0).length,
      });
    }
    result.spaces.push({
      key: record.key,
      name: record.name,
      synced: syncedText(sync),
      conflicts: sync.state.conflicts.length,
      needs_you: result.needs_you.filter((n) => n.space === key).length,
      problems: planProblems(plan).length + sync.state.lateClaims.length,
    });
  }
  // Most urgent kind first; within a kind, the one waiting longest where that is known.
  result.needs_you.sort((a, b) => NEEDS_KINDS.indexOf(a.kind) - NEEDS_KINDS.indexOf(b.kind) || (since.get(a) ?? "").localeCompare(since.get(b) ?? ""));
  result.queue.sort((a, b) => QUEUE_ACTORS.indexOf(a.by) - QUEUE_ACTORS.indexOf(b.by) || (since.get(a) ?? "").localeCompare(since.get(b) ?? ""));
  result.counts.needs_you = result.needs_you.length;
  result.abandoned.sort((a, b) => oldest(a.since, b.since) || a.task.localeCompare(b.task));
  result.counts.abandoned = result.abandoned.length;
  result.counts.qa = result.queue.filter((item) => item.by === "QA").length;
  result.counts.ci = result.queue.filter((item) => item.by === "CI" || item.by === "deploy").length;
  result.counts.agent = result.queue.filter((item) => item.by === "agent").length;
  result.counts.events = unreadCount(dashboard, new Set(chosen.map(({ record }) => record.key)));
  result.events_latest = dashboard.events?.latest ?? 0;
  result.counts.running = result.running.length;
  // Working: an agent waiting for the person or failed first, then the longest running; no agent at
  // work goes last (Needs you lists it, as stopped or checkout). Review: the longest waiting.
  const attention = ["waiting", "failed", "launching", "working", "stopped"];
  result.running.sort((a, b) => attention.indexOf(a.activity) - attention.indexOf(b.activity) || oldest(a.since, b.since) || a.task.localeCompare(b.task));
  result.review.sort((a, b) => oldest(a.since, b.since) || a.task.localeCompare(b.task));
  const cap = limit ?? LIST_LIMIT;
  const capOf = (list: keyof LiveExtents) => Math.max(cap, more[list] ?? 0);
  const shown = result.needs_you.slice(0, capOf("needs_you"));
  // The one list of PR/MRs to merge stays in a short excerpt too.
  const merge = result.needs_you.slice(capOf("needs_you")).find((item) => item.kind === "merge");
  if (merge && shown.length && !shown.some((item) => item.kind === "merge")) shown[shown.length - 1] = merge;
  result.needs_you = shown;
  result.abandoned = result.abandoned.slice(0, capOf("abandoned"));
  result.queue = excerpt(result.queue, capOf("queue"));
  result.running = result.running.slice(0, capOf("running"));
  result.review = result.review.slice(0, capOf("review"));
  result.milestones.sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999"));
  result.milestones = result.milestones.slice(0, LIST_LIMIT);
  return result;
}
