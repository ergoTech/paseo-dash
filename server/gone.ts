import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CHATS_LISTED, type ChatState, openSubAgents, type RunChat } from "../shared/chats.ts";
import { GONE_MODES, type GoneEvidence, type GoneMode } from "../shared/gone.ts";
import { holdsTask, type Task } from "../shared/model.ts";
import type { Dashboard } from "./dashboard.ts";
import { blockingTasks, cut, localHost, localRun } from "./api/view.ts";
import { readJsonFile, writeJsonFile } from "./json-file.ts";
import type { LoadedEntity } from "./plan/load.ts";
import { cardLabel, openCard } from "./qa-cards.ts";
import type { RunRecord } from "./runner/runs.ts";
import type { DeliveryStage } from "./reconcile/steps.ts";
import { agentGone, again, finish, notTwice, spaceOf, type StoppedReading, stoppedReading } from "./reconcile/stopped.ts";

/**
 * A hold whose agent is gone, read by its evidence (JOBBY-4WBAW; 03-model.md, A hold whose agent is
 * gone). The plan says a run holds the card, and no agent of this Mac works on it: the run is stopped
 * with no sub-agent of it open, or this Mac started it and lost its record. Such a card is no work in
 * progress: it leaves Working, and the one next step comes from what the card shows, strongest first
 * (shared/gone.ts GONE_EVIDENCE):
 *
 *  1. the agent's `blocked:` report, else its handoff's open questions (its own words: untrusted text);
 *  2. work not merged yet: an open or draft PR/MR, commits on its branch (reconcile/stopped.ts);
 *  3. the tasks it depends on that are not done;
 *  4. a deploy, then QA, with the age of the QA card's reading;
 *  5. the first acceptance line still open;
 *  6. the release.
 *
 * A closed chat that can go on comes first: continuing it is said before the step. The agent is gone,
 * so the owner acts, unless the step is QA's or a deploy's (the queue's, as before). Nothing here
 * releases, stops or starts anything: the hold stays until a person releases it. Every read (overview,
 * tasks.get, delivery, reconcile, the task screen) takes its step from here, so they cannot disagree.
 *
 * Under this Mac's switch (`agent-gone.json`): `on`, the default, shows it; `shadow` keeps the reads as
 * they were before and the sync pass logs how many holds would read differently (server/gone-pass.ts).
 */

const fileSchema = z.object({ version: z.literal(1), mode: z.enum(GONE_MODES) });

export const GONE_FILE = "agent-gone.json";

/** `on` unless a valid file says `shadow`; read on every use, like the other switches of this Mac. */
export function goneMode(dataDir: string): GoneMode {
  try {
    const parsed = fileSchema.safeParse(JSON.parse(readFileSync(join(dataDir, GONE_FILE), "utf8")));
    return parsed.success ? parsed.data.mode : "on";
  } catch {
    return "on";
  }
}

/** The owner's check at start: a file that cannot be used is moved aside (and reads as `on` meanwhile). */
export function checkGoneFile(dataDir: string): string | undefined {
  return readJsonFile(join(dataDir, GONE_FILE), fileSchema, () => ({ version: 1 as const, mode: "on" as const })).movedAside;
}

interface Owner {
  dataDir: string;
  owner: boolean;
  ownerReason: string;
}

export function readGoneSettings(dashboard: Owner): { mode: GoneMode; error: string } {
  return { mode: goneMode(dashboard.dataDir), error: dashboard.owner ? "" : dashboard.ownerReason };
}

export function writeGoneSettings(dashboard: Owner, change: { mode: GoneMode }): { mode: GoneMode; ok: boolean; error: string } {
  const fail = (error: string) => ({ mode: goneMode(dashboard.dataDir), ok: false, error });
  if (!dashboard.owner) return fail(dashboard.ownerReason || "Paseo Dash has not started");
  try {
    writeJsonFile(join(dashboard.dataDir, GONE_FILE), { version: 1, mode: change.mode });
  } catch (error) {
    return fail(`not saved: ${String((error as Error)?.message ?? error)}`);
  }
  return { mode: goneMode(dashboard.dataDir), ok: true, error: "" };
}

/** Evidence that asks nothing of anybody: no question or blocker of the agent, no work left unmerged, no QA or deploy. */
const ASKS_NOTHING: readonly GoneEvidence[] = ["dependencies", "acceptance", "release"];

/**
 * Whether a gone hold is one its agent simply left behind: the chat is archived or gone, this Mac has
 * the run's record, the forge was read for this stop, and the evidence asks nothing. Anything not read
 * keeps it in Needs you, and
 * overview also keeps there work in review and a card with an open decision or manual step.
 */
export function isAbandoned(gone: { evidence: GoneEvidence; record: boolean }, chat: ChatState | undefined, read: boolean): boolean {
  return read && gone.record && (chat === "archived" || chat === "gone") && ASKS_NOTHING.includes(gone.evidence);
}

export interface GoneStep {
  evidence: GoneEvidence;
  /** Who acts: the owner, since the agent is gone; QA or a deploy where the step is theirs. */
  by: "owner" | "QA" | "deploy";
  /** One line: what became of the agent, the evidence, the acceptance left. */
  why: string;
  next: string;
  /** Since when the agent is gone: its stop, else the run's start; "" when unknown. */
  since: string;
  /** Whether this Mac has the run's record (stopped here), or lost it. */
  record: boolean;
  /** The delivery stage the step stands at (delivery's `stage`). */
  stage: DeliveryStage;
  /** The card's own work merged, as the step counts it: PR/MR labels; empty when none is confirmed. */
  merged: string[];
  links: { label: string; url: string }[];
  /** Whether `why` shows a fact read from the forge, apart from the agent's words, Trello and the plan. */
  forge: boolean;
}

export interface GoneInput {
  task: Task;
  loaded: Pick<LoadedEntity, "acceptance" | "handoff">;
  /** The tasks it depends on that are not done (api/view.ts blockingTasks). */
  waitsFor: { id: string; text: string }[];
  run: RunRecord | undefined;
  chat: RunChat | undefined;
  /** This Mac's last reading of the forge for this stop (reconcile/stopped.ts); undefined before one. */
  reading: StoppedReading | undefined;
  /** The run's own PR/MR as this Mac last saw it, or as the run recorded it. */
  own: { label: string; url: string; state: string } | undefined;
  now: number;
}

/** What a reason line holds at most (needs.ts WHY_CHARS). */
const LINE = 160;
const flat = (text: string) => cut(text.replace(/\s+/g, " ").trim(), LINE);
/** The agent's own words, quoted: a quote mark inside them cannot end the quote early. */
const quote = (text: string, max: number) => `«${cut(text.replace(/[«»]/g, '"').replace(/\s+/g, " ").trim(), max)}»`;

const CONTINUE = "continue its closed chat first (open it in Paseo, or send_message to it)";

/** Stages that are QA's or a deploy's way after a merge, also when the owner acts on them (a failure, a setup). */
const QA_STAGES: readonly string[] = ["waiting_for_stage", "waiting_for_setup", "ready_for_qa", "qa_failed", "qa_passed", "qa_unclear"];

/** A handoff's answer that asks nothing. */
const NOTHING = /^(none|no|nothing|n\/a|-+|—|немає|нема|ні)\.?$/i;

/** The open questions this run's handoff left (03-model.md, Handoff: an `Open questions:` line); "" when none. */
export function handoffQuestions(handoff: LoadedEntity["handoff"], runId: string | undefined): string {
  if (!handoff || !runId || handoff.run_id !== runId) return "";
  const line = /^[ \t]*[-*]?[ \t]*open questions?[ \t]*:[ \t]*(.+)$/im.exec(handoff.text)?.[1]?.trim() ?? "";
  return NOTHING.test(line) ? "" : line;
}

/** How long ago, as a reading's age: "5m", "3h", "2d"; "" when unknown. */
export function ageOf(iso: string | undefined, now: number): string {
  const at = Date.parse(iso ?? "");
  if (!Number.isFinite(at)) return "";
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

/** A stopped run's closed sub-agents, named so their work is not done twice: "; sub-agent a1b2c3d4 closed too". */
export function closedSubAgents(chat: RunChat | undefined): string {
  const [first, ...rest] = (chat?.sub_agents ?? []).filter((sub) => sub.state === "closed");
  if (!first) return "";
  // The list is cut at CHATS_LISTED: a full one may stand for more.
  const more = rest.length + 1 >= CHATS_LISTED ? " or more" : "";
  return rest.length ? `; ${rest.length + 1}${more} closed sub-agents` : `; sub-agent ${first.id.slice(0, 8)} closed too`;
}

/** What became of the agent, as the line starts. */
function whereOf(run: RunRecord | undefined, chat: RunChat | undefined): string {
  if (!run) return "started on this Mac, which has no record of its agent";
  if (run.adopted && !run.agentId) return "tracked on this Mac without an agent in its workspace";
  if (chat?.state === "closed") return "stopped on this Mac: its chat is closed and can be continued";
  if (chat?.state === "archived") return "stopped on this Mac: its chat is archived";
  if (chat?.state === "gone") return "stopped on this Mac: its agent is gone";
  return "stopped on this Mac: its chat is not read yet";
}

/** The one step of a hold whose agent is gone, from its evidence; pure. */
export function classifyGone(input: GoneInput): GoneStep {
  const { task, loaded, waitsFor, run, chat, reading, own, now } = input;
  const resume = chat?.state === "closed";
  const lines = loaded.acceptance.filter((line) => !line.done);
  const left = lines.length ? `${lines.length} of ${loaded.acceptance.length} acceptance lines open` : "";
  const landed = reading?.landed.length ? reading.landed.map((pr) => pr.label) : own?.state === "merged" ? [own.label] : [];
  const names = landed.join(", ");
  const blocked = /^blocked: /.test(task.progress_note ?? "") ? task.progress_note!.slice("blocked: ".length).trim() : "";
  const asked = handoffQuestions(loaded.handoff, task.run_id);
  // What the agent says it waits on is answered first; then it goes on in its chat, or starts again.
  // With work merged, starting it again would redo that work: the release to done is the way on.
  const tell = resume ? "then tell it there" : landed.length ? `then ${finish} once nothing is left; ${again}` : "then release it: to todo to start it again with that, or to done if nothing is left";

  // Work standing that is not merged: the forge's reading, else the run's own PR/MR as last seen.
  let work: { fact: string; next: string; forge: boolean } | undefined;
  if (reading?.pending.length) {
    const more = reading.pending.length > 1 ? ` (+${reading.pending.length - 1} more)` : "";
    const share = reading.partial ? `partial merge: ${reading.landed.length} merged, still open: ${reading.open.map((pr) => pr.label).slice(0, 4).join(", ")}; ` : "";
    work = { fact: reading.pending[0]!.text, next: `${share}${reading.pending[0]!.next}${more}; ${landed.length ? again : notTwice}`, forge: reading.pending[0]!.forge };
  } else if (reading?.earlier) {
    work = { fact: `${names} merged before this run started`, next: reading.next, forge: true };
  } else if (!reading && own && own.state !== "merged") {
    const step =
      own.state === "closed"
        ? `${own.label} was closed without a merge: reopen it or open a PR/MR for what is left`
        : own.state === "open" || own.state === "draft"
          ? `${own.label} is ${own.state === "draft" ? "a draft: finish it and mark it ready" : "open: review and merge it"}, or close it if it is not this card's work`
          : `check ${own.label}: merge it if it is still open, or close it if it is not this card's work`;
    // "recorded" is the plan's link, with no state the forge said.
    work = { fact: `${own.label} ${own.state}`, next: `${step}; ${notTwice}`, forge: own.state !== "recorded" };
  }

  type Found = Pick<GoneStep, "evidence" | "next" | "forge"> & { fact: string; by?: GoneStep["by"]; stage?: DeliveryStage };
  let found: Found;
  if (blocked) {
    const also = asked ? `; its handoff also asks: ${quote(asked, 100)}` : "";
    found = { evidence: "blocked", forge: false, fact: `it reported blocked: ${blocked}`, next: `settle what it reported blocking it: ${quote(blocked, 140)}${also}; ${tell}` };
  } else if (asked) {
    found = { evidence: "question", forge: false, fact: `its handoff asks: ${asked}`, next: `answer the open questions of its handoff: ${quote(asked, 140)}; ${tell}` };
  } else if (work) {
    found = { evidence: "work", forge: work.forge, fact: work.fact, next: work.next, stage: reading?.stage ?? "waiting_for_merge" };
  } else if (waitsFor.length) {
    const ids = waitsFor.map((other) => other.id);
    const named = `${ids.slice(0, 4).join(", ")}${ids.length > 4 ? ` and ${ids.length - 4} more` : ""}`;
    found = { evidence: "dependencies", forge: false, fact: `it waits for ${waitsFor.map((other) => other.text).join(", ")}`, next: `it waits for ${named}, not done yet: settle ${ids.length > 1 ? "those" : "that"} first; ${tell}` };
  } else if (reading?.landed.length && (reading.next_by === "QA" || reading.next_by === "deploy" || QA_STAGES.includes(reading.stage)) && !(reading.stage === "ready_for_qa" && reading.next_by !== "QA")) {
    const deploy = reading.next_by === "deploy" || (reading.stage === "waiting_for_stage" && reading.next_by !== "QA");
    const cards = reading.qa?.map((qa) => `${openCard(qa)}${ageOf(qa.card.checked, now) ? `, ${ageOf(qa.card.checked, now)} ago` : ""}`).join("; ");
    const by = reading.next_by === "QA" || reading.next_by === "deploy" ? reading.next_by : "owner";
    found = { evidence: deploy ? "deploy" : "qa", forge: !cards, fact: cards ? `Trello ${cards}` : `${names} merged`, next: reading.next, by };
  } else if (landed.length && lines.length) {
    const more = lines.length > 1 ? ` (${lines.length - 1} more open)` : "";
    // A decision or manual step the plan names is settled before the lines (reconcile/plan-gate.ts).
    const settle = reading?.next.startsWith("settle first: ") ? `${reading.next.slice(0, reading.next.indexOf("; then ") + 1 || undefined)} ` : "";
    found = {
      evidence: "acceptance",
      forge: true,
      fact: `${names} merged`,
      next: `${settle}${names} ${landed.length > 1 ? "are" : "is"} merged: do and tick the first open acceptance line ${quote(lines[0]!.text, 120)}${more}, then ${finish}; ${again}`,
      stage: "ready_for_qa",
    };
  } else if (landed.length) {
    found = { evidence: "release", forge: true, fact: `${names} merged`, next: reading?.landed.length ? reading.next : `${names} is merged: check it, then ${finish}; ${again}`, stage: "ready_to_accept" };
  } else {
    const unread = reading ? "" : " (its forge is not read yet)";
    found = {
      evidence: "release",
      forge: false,
      fact: `no merge of its own is confirmed${unread}`,
      next: `no merge of its own is confirmed${unread}: check its branch and PR/MR, then release it: to done if it is finished, to todo to start it again`,
      stage: "in_work",
    };
  }
  const by = found.by ?? "owner";
  const next = resume && by === "owner" && !found.next.includes("continue its closed chat") ? `${CONTINUE}; ${found.next}` : found.next;
  // Unmerged work stays said beside a stronger reason: a draft PR/MR behind a blocker is still there.
  const beside = work && found.evidence !== "work" ? work.fact : "";
  const qaLinks = found.evidence === "qa" ? (reading?.qa ?? []).map(({ card }) => ({ label: cardLabel(card), url: card.url })) : [];
  const forge = reading?.sources ?? (own ? [{ label: `${own.label} ${own.state}`, url: own.url }] : []);
  return {
    evidence: found.evidence,
    by,
    // The short facts first: the agent's own words are cut, and said whole in `next`.
    why: flat([`${whereOf(run, chat)}${closedSubAgents(chat)}`, beside, cut(found.fact, 90), left].filter(Boolean).join("; ")),
    next,
    since: run?.activityAt ?? task.run_started ?? "",
    record: Boolean(run),
    forge: found.forge || Boolean(beside && work?.forge),
    stage: found.stage ?? reading?.stage ?? "in_work",
    merged: landed,
    links: [...qaLinks, ...forge.filter((link) => !qaLinks.some((qa) => qa.url === link.url))],
  };
}

/** This Mac's claim of the run is still on its way to the plan repository: a start, not a lost record (needs.ts claiming). */
function claimingRun(dashboard: Dashboard, task: Task): boolean {
  if (!task.run_id) return false;
  for (const { sync } of dashboard.spaces.values()) {
    if (sync.journalEntries.some(({ op }) => op.kind === "claim" && op.run.run_id === task.run_id)) return true;
  }
  return false;
}

/**
 * The step of a card whose agent is gone on this Mac; undefined when it is not one: an agent at work,
 * waiting or failed; another machine's run; a sub-agent of it still open (JOBBY-HCXY5); a tracked
 * checkout on the trunk; or a review that waits for its own PR/MR's merge, as before.
 */
export function goneStep(dashboard: Dashboard, task: Task, host = localHost(), now = Date.now()): GoneStep | undefined {
  if (!holdsTask(task)) return undefined;
  const run = localRun(dashboard.runs, task);
  if (!agentGone(task, run, host, claimingRun(dashboard, task))) return undefined;
  const chat = dashboard.chats.of(run);
  if (openSubAgents(chat).length) return undefined;
  const space = spaceOf(dashboard, task);
  const loaded = space?.sync.plan.entities.get(task.id);
  if (!space || !loaded) return undefined;
  const reading = stoppedReading(dashboard, task, host);
  const seen = dashboard.prs.seen.get(task.id);
  const own = seen && seen.run_id === task.run_id ? { label: seen.label, url: seen.url, state: seen.state } : task.run_pr ? { label: task.run_pr.replace(/^https:\/\/[^/]+\//, ""), url: task.run_pr, state: "recorded" } : undefined;
  // In review an agent may well have closed once its PR/MR was open: that card waits for the merge in
  // Review, and one with no PR/MR for acceptance, as before; only merged work or unmerged work of
  // another branch makes it a hold to look at here.
  if (task.status === "review" && !reading?.landed.length && !(reading?.pending.length && !own)) return undefined;
  return classifyGone({ task, loaded, waitsFor: blockingTasks(space.sync.plan, task), run, chat, reading, own, now });
}
