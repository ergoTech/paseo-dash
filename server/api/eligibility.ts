import { holdsOn, type LimitHold, limitText } from "../autopilot.ts";
import type { OutsideChat } from "../../shared/chats.ts";
import type { EligibilityCode, EligibilityKind, EligibilityReason } from "../../shared/eligibility.ts";
import { hasLiveRun, type Task, unheld } from "../../shared/model.ts";
import type { Dashboard } from "../dashboard.ts";
import type { Plan } from "../plan/load.ts";
import { openQuestion } from "../plan/questions.ts";
import { OUTSIDE_NEXT, outsideReason } from "./outside.ts";
import { ownerGate, requirementText } from "./start-verdict.ts";
import { blockers, cut, humanWork, manualHold } from "./view.ts";

/**
 * Every recorded fact that keeps a waiting task from starting (shared/eligibility.ts), from what is in
 * memory: the plan index, the mapping, the last readings of merged work and of open chats, and the
 * autopilot's usage hold. No git, forge or provider is asked, so a board may call it for every card.
 */

const KIND: Record<EligibilityCode, EligibilityKind> = {
  outside_chat: "local",
  dependencies: "dependency",
  human_label: "manual",
  merged: "manual",
  requirement: "manual",
  open_question: "manual",
  manual_only: "manual",
  unheld: "manual",
  no_project: "local",
  unlisted_project: "local",
  not_mapped: "local",
  usage_limit: "automatic",
  usage_floor: "automatic",
  preflight: "local",
};

export function eligibility(code: EligibilityCode, reason: string, next: string): EligibilityReason {
  return { code, kind: KIND[code], reason, next };
}

export interface EligibilityFacts {
  /** The space's projects mapped on this Mac. */
  mapping: Record<string, string | null>;
  /** Open chats outside the dashboard that name the task, when Paseo's list was read. */
  outside: OutsideChat[];
}

/** What holds every automatic start on this Mac now: read once, then asked for each task. */
export interface AutomaticHold {
  limits: LimitHold[];
  /** The provider a task's start would use, as last resolved; undefined when not known. */
  providerOf: (space: string, task: Task) => string | undefined;
  /** The usage floor's recent verdict for this Mac's default provider; "" when it holds nothing or none is recent. */
  floor: string;
}

/** For a caller that only asks which fact decides: an automatic hold never does. */
export const NO_HOLD: AutomaticHold = { limits: [], providerOf: () => undefined, floor: "" };

export function automaticHold(dashboard: Dashboard): AutomaticHold {
  const autopilot = dashboard.autopilot;
  return {
    limits: autopilot?.read().limits ?? [],
    providerOf: (space, task) => autopilot?.knownProvider(space, task),
    floor: autopilot?.freshFloorHold() ?? "",
  };
}

/** Todo with no run, or in progress with none: the only tasks that have reasons. */
export function waitsToStart(task: Task): boolean {
  return !hasLiveRun(task) && (task.status === "todo" || unheld(task));
}

/** The open chats that name the task, from the last listing; none while there is no listing to trust. */
export function knownOutside(dashboard: Dashboard, task: Task): OutsideChat[] {
  // Scanning the listing is for a card that can still be started only.
  if (!waitsToStart(task)) return [];
  const chats = dashboard.outsideChats;
  return chats.loaded && !chats.error ? chats.of(task.id) : [];
}

/**
 * The reasons of a task that waits to be started (todo, or in progress with no run), in the order of
 * ELIGIBILITY_CODES; none for any other. An empty list means unknown until the start check.
 */
export function eligibilityOf(dashboard: Dashboard, plan: Plan, task: Task, facts: EligibilityFacts, held: AutomaticHold): EligibilityReason[] {
  if (!waitsToStart(task)) return [];
  const out: EligibilityReason[] = [];
  const add = (code: EligibilityCode, reason: string, next: string) => out.push(eligibility(code, reason, next));

  if (facts.outside.length) add("outside_chat", outsideReason(facts.outside), OUTSIDE_NEXT);
  const waits = blockers(plan, task);
  if (waits.length) add("dependencies", cut(`waits for ${waits.join("; ")}`, 200), "finish or start what it waits for first");
  const human = humanWork(plan, task);
  if (human) add("human_label", human, "the user does it, or removes the label; start_task only if the user asks for this one task");
  const gate = ownerGate(dashboard, plan, task);
  if (gate?.needs === "merged") add("merged", gate.reason, gate.next);
  if (task.requires.length) {
    add("requirement", cut(task.requires.map(requirementText).join("; "), 200), "the user settles it and takes it off (update_task requires []), then it can start");
  }
  const question = openQuestion(plan.entities.get(task.id)?.brief ?? "");
  if (question) add("open_question", cut(`an open question in its brief: ${question}`, 200), "the user answers it in the brief (ticks it [x] or removes it); start_task only if the user asks for this one task");
  const manual = manualHold(task);
  if (manual) add("manual_only", manual, "the user starts it, or turns Manual only off on its screen; start_task only if the user asks for this one task");
  if (unheld(task)) add("unheld", "in progress with no run; only a person starts it again", "the user starts it, closes it or puts it back to todo");

  if (!task.project) add("no_project", "it has no project", "set its project");
  else if (!plan.space?.projects[task.project]) add("unlisted_project", `project ${task.project} is not one of the space's projects`, "add the project to the space, or set another project on the task");
  else if (!facts.mapping[task.project]) add("not_mapped", `project ${task.project} is not mapped on this Mac`, "open the project in Paseo on this Mac");

  // A card whose provider is not known says every hold, each naming its provider.
  const provider = held.limits.length ? held.providerOf(plan.space?.key ?? "", task) : undefined;
  const limited = holdsOn(held.limits, provider);
  if (limited.length) add("usage_limit", cut(limited.map(limitText).join("; "), 200), "wait until then, or start this one task yourself");
  // The floor was read for this Mac's default provider: a task or space that picks a profile may use another one.
  if (held.floor && !task.agent_profile && !plan.space?.defaults.agent_profile) add("usage_floor", cut(held.floor, 200), "wait for the usage window to reset, or start this one task yourself");
  return out;
}
