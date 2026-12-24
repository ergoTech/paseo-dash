import type { NEW_START_STATES } from "../shared/api.ts";
import type { Task } from "../shared/model.ts";
import type { LoadedEntity } from "./plan/load.ts";
import type { SpaceEntry } from "./api/resolve.ts";
import { instructionsParts } from "./api/reads.ts";
import { questionHold, taskSection } from "./api/view.ts";
import { agentHold } from "./api/start-verdict.ts";
import type { Dashboard } from "./dashboard.ts";
import type { WriteContext } from "./api/writes.ts";
import { startWithoutAsking } from "./godmode-settings.ts";
import { pickForTask, taskSignals } from "./runner/model-policy.ts";
import { hashText, taskInstructions, taskPartKey } from "./runner/seen.ts";

export { openQuestion } from "./plan/questions.ts";

/**
 * A new task created ready asks for its start (JOBBY-H3ZEX): on this Mac, unless a person turned
 * "Start new ready tasks" off in Settings → Autopilot or asked for To Do only, the task gets an
 * autopilot flag. The autopilot then starts it once, as it starts any flagged task: under its limit
 * of runs at work (a full limit keeps the flag waiting, with its state in Live and the next pass after
 * each sync trying again), only what an ordinary start would start, never a person's work, with the
 * mode and effort of every start (server/runner/profiles.ts: this Mac's defaults below the profile's).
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
  if (asked === false) return { start: "todo_only", note: "kept in To Do as asked, marked manual only: nothing starts it on its own; start it when you want" };
  if (!autopilot) return { start: "todo_only", note: "Paseo Dash has not started its autopilot on this Mac; start it when you want" };
  const defaults = autopilot.startDefaults();
  if (asked === undefined && !defaults.new_tasks) {
    return { start: "todo_only", note: "kept in To Do: this Mac does not start new tasks on its own (Settings → Autopilot → Start new ready tasks)" };
  }
  const why = waitReason(ctx.dashboard, space, task);
  if (why) return { start: "waits", note: why };
  const key = space.record.key;
  const floor = await autopilot.floorFor(key, task);
  if (floor.hold && floor.left) return { start: "todo_only", note: `only added to To Do, not started: ${floor.hold}. Start it when you want` };
  if (by === "chatgpt" && !startWithoutAsking(ctx.dashboard.dataDir)) {
    return { start: "asks_first", note: `not started: on this Mac a start through ChatGPT is read back first. Call start_task with task ${id} now: its read-back is the one question` };
  }
  let accepted: string[] = [];
  if (by === "dashboard") {
    // The person wrote this brief here: its text counts as seen. The space's start template does not;
    // a version someone else wrote waits until it is opened once, as for every autopilot start.
    const text = taskInstructions(loaded!.brief, loaded!.acceptance.map((a) => a.text), loaded!.handoff?.text, loaded!.clarifications);
    ctx.dashboard.seen?.mark(key, { key: taskPartKey(id), text });
  } else {
    // As a start without asking: the user heard of the text through ChatGPT; nothing is marked seen.
    accepted = (await instructionsParts(space, loaded!)).map((part) => hashText(part.text));
  }
  autopilot.queue(key, [{ task: id, accepted }]);
  void autopilot.pass(ctx, true).catch(() => undefined);
  return { start: "queued", note: await queuedNote(ctx, space, task, loaded!, floor.hold) };
}

/** Why a new todo task is not given to the autopilot; "" when nothing holds it back. */
function waitReason(dashboard: Dashboard, space: SpaceEntry, task: Task): string {
  const plan = space.sync.plan;
  const question = questionHold(plan, task);
  const human = agentHold(dashboard, plan, task);
  // An open question is said below, after a blocker: answering it is this task's own step.
  if (human && human !== question) return `not started: ${human}; start it from its own screen to give it to an agent`;
  const section = taskSection(plan, task);
  if (section === "blocked") return "not started: it waits for other tasks to be done; start it once they are";
  if (section !== "ready") return `not started: it is ${section}`;
  if (question) return `not started: ${question}; answer it, then start the task`;
  if (!task.project || !space.record.mapping[task.project]) return `not started: project ${task.project ?? "(none)"} is not mapped on this Mac`;
  return "";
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
          // As every start picks (server/api/reads.ts planStart): the note says what the start will use.
          policy: macStart.auto_model ? pickForTask(taskSignals(task, loaded)) : undefined,
        })
        .catch(() => undefined)
    : undefined;
  const settings = choice?.ok ? ` on ${choice.settings.modelId} in ${choice.settings.mode}, effort ${choice.settings.effort}` : "";
  return `queued on this Mac's autopilot: it starts once${settings}${slots}${unknown ? `; not yet: ${unknown}` : ""}`;
}
