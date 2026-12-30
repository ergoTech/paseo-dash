import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { CANDIDATE_GROUPS, type startCandidatesRpc } from "../../shared/api.ts";
import { hasLiveRun, holdsTask, type RequirementKind, type Task, unheld } from "../../shared/model.ts";
import type { EligibilityCode, EligibilityReason } from "../../shared/eligibility.ts";
import { sameLabel } from "../../shared/labels.ts";
import { limitText } from "../autopilot.ts";
import { automaticHold, eligibilityOf } from "./eligibility.ts";
import type { Plan } from "../plan/load.ts";
import { loadProfiles, nextStart } from "./batch.ts";
import type { ReadContext } from "./reads.ts";
import { resolveSpaces } from "./resolve.ts";
import { cut, plannedBranch, sortTasks } from "./view.ts";

/**
 * What of the open work can start, and on whom it waits (06-god-mode.md, Start candidates). Read
 * only: it never starts, queues or reorders anything; the order is the board's, the user's own.
 * Each todo task (and each in progress with no run) lands in one group, the first that holds it:
 * dependencies, a person's label, merged work, an owner's or an environment's requirement, an open
 * question in its brief, a label that reads like a person's work the space does not mark, its
 * project not mapped here; else an agent can take it. "agent" says only that nothing the plan
 * records holds it: when no person checked it (readiness_note), `checked` says so.
 */

type Candidates = RpcOutput<typeof startCandidatesRpc>;
type Group = (typeof CANDIDATE_GROUPS)[number];
type Row = Candidates["tasks"][number];

/**
 * Label names that read like a person's work in plans seen so far. A label the space marks
 * (defaults.human_labels) is a person's work; one of these it does not mark is only a question to
 * the person, never a verdict either way.
 */
const PERSON_LIKE = ["manual", "needs-owner", "owner", "live-check", "human", "person", "decision", "needs-decision", "waiting"];

const DECISION: RequirementKind[] = ["owner", "decision"];

const DECISION_GROUP: Group = "decision";

/** The group of each reason that decides one; "unheld" and the automatic holds leave the task for an agent. */
const GROUP_OF: Partial<Record<EligibilityCode, Group>> = {
  outside_chat: "outside_chat",
  dependencies: "dependencies",
  human_label: "person",
  merged: "merged",
  requirement: "qa_environment",
  open_question: DECISION_GROUP,
  manual_only: "person",
};

const LOCAL_GROUP: Partial<Record<EligibilityCode, Group>> = { no_project: "not_here", unlisted_project: "not_here", not_mapped: "not_here" };

/**
 * The group, why and what to do: the first reason that decides one (server/api/eligibility.ts), then a
 * label that reads like a person's work, then a project that cannot run here.
 */
export function classify(plan: Plan, task: Task, reasons: EligibilityReason[]): { group: Group; reason: string; next: string } {
  // An outside chat comes first: a chat that works on it already is the answer to "why not start it".
  const first = reasons.find((r) => GROUP_OF[r.code]);
  if (first) {
    // A requirement is the owner's to settle, or an environment's: its first one says which.
    const group = first.code === "requirement" && DECISION.includes(task.requires[0]!.kind) ? DECISION_GROUP : GROUP_OF[first.code]!;
    return { group, reason: first.reason, next: first.next };
  }
  const marked = plan.space?.defaults.human_labels ?? [];
  const like = task.labels.filter((label) => PERSON_LIKE.some((name) => sameLabel(name, label)) && !marked.some((name) => sameLabel(name, label)));
  if (like.length) {
    return {
      group: "check",
      reason: `label ${like.join(", ")} reads like a person's work, but the space does not mark it so (defaults.human_labels)`,
      next: "the user says whether an agent may do it: mark the label as a person's work in Paseo Dash, record a requirement (update_task requires), or check it (update_task readiness_note)",
    };
  }
  const away = reasons.find((r) => LOCAL_GROUP[r.code]);
  if (away) return { group: LOCAL_GROUP[away.code]!, reason: away.reason, next: away.next };
  const hold = reasons.find((r) => r.kind === "automatic");
  const start = unheld(task) ? "start_task when the user asks; reading this starts nothing" : "start_task or start_tasks when the user asks; reading this starts nothing";
  const free = unheld(task) ? "in progress with no run; nothing the plan records holds it" : "ready; nothing the plan records holds it";
  return { group: "agent", reason: hold ? cut(`${free}, but ${hold.reason}`, 300) : free, next: hold ? `${hold.next}; ${start}` : start };
}

/** A shared branch with a task under way or another candidate: the overlap known before any agent works. */
function overlapOf(plan: Plan, task: Task, branches: Map<string, string[]>): string {
  const branch = plannedBranch(plan, task);
  const others = (branches.get(branch) ?? []).filter((id) => id !== task.id);
  return others.length ? `shares branch ${branch} with ${others.join(", ")}` : "";
}

export async function startCandidates(ctx: ReadContext, input: RpcInput<typeof startCandidatesRpc>): Promise<Candidates> {
  const slots = { max: 0, active: 0, launching: 0, stopped: 0, review: 0, free: 0, hold: "" };
  const empty: Candidates = { slots, counts: {}, tasks: [], total: 0, note: "", error: "" };
  const dashboard = ctx.dashboard;
  if (!dashboard.owner && dashboard.ownerReason) return { ...empty, error: dashboard.ownerReason };
  const spaces = resolveSpaces(dashboard, input.space);
  if (!spaces.ok) return { ...empty, error: spaces.error };

  // This Mac's places: the autopilot's limit, and what each live run of this Mac does with one.
  const autopilot = dashboard.autopilot?.read();
  if (autopilot) {
    slots.max = autopilot.max_running;
    for (const run of autopilot.runs) {
      if (run.holds_place) slots.active += 1;
      if (run.activity === "launching") slots.launching += 1;
      else if (run.activity === "stopped" || run.activity === "failed") slots.stopped += 1;
      else if (!run.holds_place && run.status === "review") slots.review += 1;
    }
    slots.free = Math.max(0, slots.max - autopilot.running);
    slots.hold = autopilot.limits.map(limitText).join("; ");
  }

  const profiles = await loadProfiles(ctx);
  // One listing of Paseo's open chats for every card; where it cannot be read, the note says so.
  const chats = await dashboard.outsideChats.read();
  const counts: Record<string, number> = Object.fromEntries(CANDIDATE_GROUPS.map((g) => [g, 0]));
  const rows: Row[] = [];
  await dashboard.autopilot?.lookAtFloor();
  // Read again: the look may have found the provider each hold is judged against.
  const held = automaticHold(dashboard);
  slots.hold = [slots.hold, held.floor].filter(Boolean).join("; ");
  let total = 0;
  for (const space of spaces.value) {
    const plan = space.sync.plan;
    const tasks = [...plan.entities.values()]
      .filter((l) => l.entity.type === "task")
      .map((l) => ({ plan, task: l.entity as Task, loaded: l }))
      .filter(({ task }) => (task.status === "todo" && !hasLiveRun(task)) || unheld(task));
    // Branches of work under way and of the candidates: a shared one is an overlap known now.
    const branches = new Map<string, string[]>();
    for (const loaded of plan.entities.values()) {
      const task = loaded.entity;
      if (task.type !== "task") continue;
      const live = holdsTask(task) && task.run_branch;
      const branch = live ? task.run_branch! : tasks.some((t) => t.task.id === task.id) ? plannedBranch(plan, task) : "";
      if (branch) branches.set(branch, [...(branches.get(branch) ?? []), task.id]);
    }
    let order = 0;
    for (const { task, loaded } of sortTasks(tasks)) {
      order += 1;
      const outside = chats.ok ? dashboard.outsideChats.of(task.id) : [];
      const reasons = eligibilityOf(dashboard, plan, task, { mapping: space.record.mapping, outside }, held);
      const { group, reason, next } = classify(plan, task, reasons);
      counts[group] = (counts[group] ?? 0) + 1;
      if (input.group && group !== input.group) continue;
      total += 1;
      if (rows.length >= (input.limit ?? 20)) continue;
      rows.push({
        id: task.id,
        title: task.title,
        group,
        order,
        reason,
        next,
        codes: reasons.map((r) => r.code),
        start_with: group === "agent" || group === "check" ? nextStart(ctx, space, task, loaded, profiles) : "",
        checked: task.readiness_checked ? `${task.readiness_checked.slice(0, 10)}: ${task.readiness_note ?? "checked"}` : "",
        overlap: overlapOf(plan, task, branches),
      });
    }
  }
  const agents = counts.agent ?? 0;
  const unread = chats.ok ? "" : ` Paseo's chats could not be read (${chats.error}), so chats outside the dashboard were not checked.`;
  const note = cut(
    `${agents} for an agent now${slots.max ? `, ${slots.free} of ${slots.max} places free` : ""}${slots.hold ? `; ${slots.hold}` : ""}.${unread} Read only: nothing started or moved. Overlap of files is known only once agents work: an empty overlap is not a check.`,
    500,
  );
  return { slots, counts, tasks: rows, total, note, error: "" };
}
