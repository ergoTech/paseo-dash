import type { NEW_START_STATES } from "../shared/api.ts";
import type { Task } from "../shared/model.ts";
import type { LoadedEntity } from "./plan/load.ts";
import type { SpaceEntry } from "./api/resolve.ts";
import { instructionsParts, instructionTexts, templateRelied } from "./api/reads.ts";
import { questionHold, taskSection } from "./api/view.ts";
import { agentHold } from "./api/start-verdict.ts";
import type { Dashboard } from "./dashboard.ts";
import type { WriteContext } from "./api/writes.ts";
import { startWithoutAsking } from "./godmode-settings.ts";
import { pickForTask, taskSignals } from "./runner/model-policy.ts";
import { hashText, taskPartKey } from "./runner/seen.ts";
import { otherRules } from "./other-rules.ts";
import { flagScope } from "./autopilot.ts";

export { openQuestion } from "./plan/questions.ts";

/**
 * A new task created ready asks for its start (JOBBY-H3ZEX): on this Mac, unless a person turned
 * "Start new ready tasks" off in Settings → Autopilot or asked for To Do only, the task gets an
 * autopilot flag. The autopilot then starts it once, as it starts any flagged task: under its limit
 * of runs at work (a full limit keeps the flag waiting, with its state in Live and the next pass after
 * each sync trying again), only what an ordinary start would start, never a person's work, with the
 * mode and effort of every start (server/runner/profiles.ts: this Mac's defaults below the profile's).
 *
 * The request is judged once, here. Only a saved flag can wake it later; with none, a later change (a
 * finished dependency, an answer, more of the limit left) starts nothing on its account. The note says
 * which of the two happened, and which other rule of this Mac could still take the card.
 *
 * Nothing here widens who may start: a task ChatGPT creates through God Mode is flagged only while this
 * Mac lets ChatGPT start without asking (06-god-mode.md, Starting without asking); otherwise its answer
 * names the one step left, start_task of that task, whose read-back the user answers. And while the
 * provider's limit is short of the usage floor (server/rate-limit.ts floorVerdict), the task is only added
 * to To Do: no flag, so nothing here starts it once the limit is back (the owner's choice, 2026-12-20).
 * Only an explicit To Do only (`start: false`) is written to the task itself, as `manual_only`
 * (createTask): it holds on every machine. This Mac's switch and the usage floor hold just this create.
 * What is left being unknown only keeps the flag waiting: a read that failed once costs no task its start.
 */

export type NewStartState = (typeof NEW_START_STATES)[number];

export interface NewStart {
  /**
   * "": not a todo task, nothing to start. queued: flagged; the autopilot starts it once a slot is free.
   * todo_only: kept in To Do (asked so, this Mac's setting is off, or the limit is short of the usage
   * floor). waits: not started, `note` says why (blocked, open questions, a person's work, not mapped here). asks_first: ChatGPT may start it
   * only through start_task's read-back.
   */
  start: NewStartState;
  note: string;
}

/** Who created the task: a person in Paseo Dash, or any other caller of tasks.create (God Mode). */
export type CreatedBy = "dashboard" | "chatgpt";

/**
 * Asks for the start of a task just created, as the module comment says. `asked`: the caller's own
 * choice (true: start once ready; false: To Do only); absent follows this Mac's setting.
 */
export async function startNew(ctx: WriteContext, space: SpaceEntry, id: string, by: CreatedBy, asked: boolean | undefined): Promise<NewStart> {
  const loaded = space.sync.plan.entities.get(id);
  const task = loaded?.entity;
  if (task?.type !== "task" || task.status !== "todo") {
    // A draft keeps the mark once accepted: said now, as nothing else will.
    return { start: "", note: task?.type === "task" && task.manual_only ? "marked manual only: once accepted, nothing starts it on its own" : "" };
  }
  const autopilot = ctx.dashboard.autopilot;
  if (asked === false) return { start: "todo_only", note: `kept in To Do as asked, ${NO_FLAG}: it is marked manual only, so no rule starts it on its own; start it when you want` };
  if (!autopilot) return { start: "todo_only", note: `${NO_FLAG}: Paseo Dash has not started its autopilot on this Mac; start it when you want` };
  // What no flag means for the person, and the other rules that need no request for this card.
  const others = () => otherRules(ctx.dashboard, space, task).map((rule) => ` Separately, ${rule}.`).join("");
  const defaults = autopilot.startDefaults();
  if (asked === undefined && !defaults.new_tasks) {
    return { start: "todo_only", note: `kept in To Do, ${NO_FLAG}: this Mac does not start new tasks on its own (Settings → Autopilot → Start new ready tasks). Turning that on later does not wake this task: press Start, or use its Autopilot switch.${others()}` };
  }
  const wait = waitReason(ctx.dashboard, space, task);
  // A person's work or an open question holds every rule: no other rule is named for those.
  if (wait) return { start: "waits", note: `not started, ${NO_FLAG}: ${wait.why}. ${wait.step}.${wait.held ? "" : others()}` };
  const key = space.record.key;
  const floor = await autopilot.floorFor(key, task);
  if (floor.hold && floor.left) {
    return { start: "todo_only", note: `only added to To Do, not started, ${NO_FLAG}: ${floor.hold}. The limit coming back does not wake this request: press Start then, or use its Autopilot switch.${others()}` };
  }
  if (by === "chatgpt" && !startWithoutAsking(ctx.dashboard.dataDir)) {
    return { start: "asks_first", note: `not started, ${NO_FLAG}: on this Mac a start through ChatGPT is read back first. Call start_task with task ${id} now: its read-back is the one question.${others()}` };
  }
  let accepted: string[] = [];
  const parts = instructionTexts(space.sync.root, loaded!, templateRelied(ctx.dashboard, key, loaded!.entity));
  if (by === "dashboard") {
    // The person wrote this brief here and asked for its start: that approves its text. The space's
    // start template is someone's too: it waits for its own approval, as for every unattended start.
    const own = parts.find((part) => part.key === taskPartKey(id))!;
    ctx.dashboard.seen?.approve(key, own);
  } else {
    // As a start without asking: the user heard of the text through ChatGPT; nothing is marked.
    accepted = (await instructionsParts(space, loaded!, ctx.dashboard)).map((part) => hashText(part.text));
  }
  const waiting = parts.filter((part) => !ctx.dashboard.seen?.approved(key, part) && !accepted.includes(hashText(part.text)));
  autopilot.queue(key, [{ task: id, accepted, scope: flagScope(task) }]);
  void autopilot.pass(ctx, true).catch(() => undefined);
  const approval = waiting.length ? `; it also waits for your approval of ${waiting.map((part) => part.name).join(", ")} (on its screen; showing a text does not approve it)` : "";
  return { start: "queued", note: `${await queuedNote(ctx, space, task, loaded!, floor.hold)}${approval}` };
}

/** Said in every answer of a create that saved no flag. */
const NO_FLAG = "no autopilot flag saved";

interface Wait {
  why: string;
  /** What the person does: each needs a new request. */
  step: string;
  /** It holds every automatic start: no other rule takes the card either. */
  held?: boolean;
}

/** Why a new todo task is not given to the autopilot; undefined when nothing holds it back. */
function waitReason(dashboard: Dashboard, space: SpaceEntry, task: Task): Wait | undefined {
  const plan = space.sync.plan;
  const question = questionHold(plan, task);
  const human = agentHold(dashboard, plan, task);
  // An open question is said below, after a blocker: answering it is this task's own step.
  if (human && human !== question) return { why: human, step: "Start it from its own screen to give it to an agent", held: true };
  const section = taskSection(plan, task);
  if (section === "blocked") {
    return { why: "it waits for other tasks to be done", step: "This was checked once, so their completion does not wake this request: use its Autopilot switch to have it start then, or press Start once they are done", held: Boolean(question) };
  }
  if (section !== "ready") return { why: `it is ${section}`, step: "Start it from its own screen once it is ready", held: Boolean(question) };
  if (question) return { why: question, step: "Answer it, then press Start or use its Autopilot switch", held: true };
  if (!task.project || !space.record.mapping[task.project]) {
    return { why: `project ${task.project ?? "(none)"} is not mapped on this Mac`, step: "Open it in Paseo, then press Start or use the Autopilot switch on the task's screen" };
  }
  return undefined;
}

/** What the queued flag will start with and what it waits for now, as Live shows it. */
async function queuedNote(ctx: WriteContext, space: SpaceEntry, task: Task, loaded: LoadedEntity, unknown: string): Promise<string> {
  const read = ctx.dashboard.autopilot!.read();
  const slots = read.running >= read.max_running ? `; all ${read.max_running} slots are in use, so it waits in the queue and starts once one is free` : "";
  const paseo = ctx.dashboard.paseo;
  const macStart = ctx.dashboard.autopilot!.startDefaults();
  const choice = paseo
    ? await ctx.dashboard.profiles
        .choose(paseo, {
          task: task.agent_profile,
          space: space.sync.plan.space?.defaults.agent_profile,
          mode: { space: space.sync.plan.space?.defaults.mode, mac: { id: macStart.mode, provider: macStart.mode_provider } },
          macEffort: macStart.effort,
          strictAuto: macStart.strict_auto,
          // As every start picks (server/api/reads.ts planStart): the note says what the start will use.
          policy: macStart.auto_model ? pickForTask(taskSignals(task, loaded)) : undefined,
        })
        .catch(() => undefined)
    : undefined;
  const settings = choice?.ok ? ` on ${choice.settings.modelId} in ${choice.settings.mode}, effort ${choice.settings.effort}` : "";
  // Under a required Auto mode a refusal is not a passing state: said now, not only in Live.
  // It leads, without "it starts once": the reason and the next step must survive a cut.
  if (macStart.strict_auto && choice && !choice.ok) return `queued, autopilot flag saved on this Mac, but it cannot start: ${choice.error} The flag stays until you turn it off.`;
  return `queued, autopilot flag saved on this Mac: it starts once${settings}, checked after each sync of the plans and when a run here stops, and stays until then or until you turn it off${slots}${unknown ? `; not yet: ${unknown}` : ""}`;
}
