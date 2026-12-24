import { z } from "zod";
import { readJsonFile, writeJsonFile } from "../json-file.ts";
import type { Way } from "../reconcile/ties.ts";

/**
 * Runtime state of the runs started on this machine (`plugin-data/dashboard/runs.json`, 0600): the
 * start job's attempts with the exact requests each one sends (I6), the workspace and agent it
 * created, and what the agent is doing. Only this machine knows it; the plan repo has the run's
 * coarse state (03-model.md, Run activity).
 */

export const ACTIVITIES = ["launching", "working", "waiting", "needs_input", "failed", "stopped"] as const;
export type Activity = (typeof ACTIVITIES)[number];

/** What a `needs_input` agent waits on: a permission (a tool, a plan, a mode) or its questions to the user. */
export const WAITING_KINDS = ["permission", "question"] as const;
export type WaitingKind = (typeof WAITING_KINDS)[number];

const attemptSchema = z.object({
  n: z.number().int().positive(),
  /** `dashboard:<run_id>:<n>`: one key per attempt, never reused with another request (I6). */
  key: z.string(),
  workspaceRequest: z.record(z.string(), z.unknown()),
  agentRequest: z.record(z.string(), z.unknown()),
  workspaceId: z.string().optional(),
  agentId: z.string().optional(),
  state: z.enum(["pending", "workspace", "agent", "done", "failed"]),
  error: z.string().optional(),
  /**
   * Why what came of the asked-for agent is not known (runner.ts): it is only looked for from then on,
   * never asked for again. The state stays `agent`, which an older plugin reads as unfinished.
   */
  unclear: z.string().optional(),
});
export type Attempt = z.output<typeof attemptSchema>;

/**
 * A workspace a person tracked as a task ("Track as task", 05-architecture.md, Tracking a Paseo
 * workspace as a task): no start job made it, and its agent has no dashboard tools.
 */
const adoptedSchema = z.object({
  /** Paseo's `workspaceKind`: only a `worktree` may ever be handed to a later start. */
  kind: z.string(),
  /** The workspace's directory when it was tracked. */
  directory: z.string(),
  /** The trunk when the workspace is on it: then no PR/MR, and "landed" is read instead. */
  trunk: z.string().optional(),
  /** The last landed reading of a trunk checkout. */
  landed: z
    .object({
      head: z.string(),
      clean: z.boolean(),
      landed: z.boolean(),
      at: z.string(),
      /** Paseo shows the workspace archived (or no longer has it). */
      archived: z.boolean(),
      error: z.string().optional(),
    })
    .optional(),
});
export type Adopted = z.output<typeof adoptedSchema>;

/** A checkout a sub-agent of the run worked in: its Paseo project, that project's main checkout and its branch. */
const subCheckoutSchema = z.object({ projectId: z.string(), root: z.string(), branch: z.string(), remote: z.string().optional() });
export type SubCheckout = z.output<typeof subCheckoutSchema>;

/** One PR/MR of a card in any repository, as its last reading had it (tracker/card-prs.ts). */
const cardPrSchema = z.object({
  url: z.string(),
  /** "#7", "!412". */
  label: z.string(),
  /** The label in the card's own project, else with the repository's path: "acme/gateway!6". */
  name: z.string(),
  /** In the card's own project's repository. */
  home: z.boolean(),
  /** Its repository's path, `acme/gateway`. */
  repo: z.string(),
  state: z.enum(["open", "draft", "merged", "closed"]),
  title: z.string(),
  head: z.string(),
  headSha: z.string(),
  base: z.string(),
  /** The branch work is merged into in its repository; "" when not known. */
  target: z.string(),
  mergeSha: z.string(),
  mergedAt: z.string(),
  createdAt: z.string(),
  /** Null when not read; "none" also when every check was skipped or neutral. */
  checks: z.object({ state: z.enum(["passing", "failing", "pending", "waiting", "none"]), passed: z.number(), failing: z.array(z.string()) }).nullable(),
  review: z.string(),
  merge: z.object({ state: z.enum(["yes", "no", "unknown"]), why: z.string() }),
  ways: z.array(z.custom<Way>((value) => typeof value === "string")),
});
export type CardPr = z.output<typeof cardPrSchema>;

const runSchema = z.object({
  run_id: z.string(),
  space: z.string(),
  task: z.string(),
  project: z.string(),
  projectId: z.string(),
  branch: z.string(),
  started: z.string(),
  attempts: z.array(attemptSchema),
  workspaceId: z.string().optional(),
  agentId: z.string().optional(),
  /** `undecided` while the claim's push had no clear answer: nothing is created until it is won (I5). */
  claim: z.enum(["won", "undecided"]).default("won"),
  activity: z.enum(ACTIVITIES),
  activityAt: z.string(),
  /** The run's secret for the agent tools bridge; only its own agent has it. */
  token: z.string().optional(),
  /** A merge request URL the agent reported; checked against the run's branch before it counts. */
  reportedPr: z.string().optional(),
  /** The start failed with no agent under the run (not asked for, or refused by Paseo) and released its own claim: its failure stays news. */
  released: z.boolean().optional(),
  /** What the agent asks the user for, while `needs_input`. */
  waitingFor: z.string().optional(),
  /** Whether that is a permission or questions, while `needs_input`; absent reads as a permission. */
  waitingKind: z.enum(WAITING_KINDS).optional(),
  /** The agent's latest reply, cut short. */
  lastMessage: z.string().optional(),
  error: z.string().optional(),
  adopted: adoptedSchema.optional(),
  /** When this run's agent was confirmed stopped after the run ended (D23). Versions before `stop` set it on the attempt. */
  stoppedAt: z.string().optional(),
  /**
   * The one stop of this run's agent (server/runner/stop.ts): `sent` until the command answers, then
   * `confirmed`, `failed` or `unknown`; `skipped` when none was due. A value that cannot be read stays
   * `unknown`, so no second command follows from it.
   */
  stop: z
    .object({ at: z.string(), state: z.enum(["sent", "confirmed", "failed", "unknown", "skipped"]), why: z.string().optional() })
    .optional()
    .catch({ at: "", state: "unknown" }),
  /** When a person archived the run's workspace from the dashboard. */
  workspaceArchivedAt: z.string().optional(),
  /**
   * The mode and effort the start passed to `agents.create`, each id with where it came from as a
   * person hears it ("High (high, this Mac's default)"); absent for runs started before it was kept and tracked ones.
   */
  asked: z
    .object({
      modeId: z.string().optional(),
      mode: z.string(),
      effortId: z.string().optional(),
      effort: z.string(),
      /** The model id passed; absent in runs started before it was kept. */
      modelId: z.string().optional(),
    })
    .optional(),
  /**
   * What the agent said it waits on when it ended its turn (task_report's `waiting_for`): CI, a review,
   * its sub-agents or the user. Cleared when its next turn starts; facts from Paseo and the forge
   * decide whether it still holds (server/needs.ts).
   */
  waitingOn: z.object({ kind: z.enum(["ci", "review", "subagent", "user"]), note: z.string().optional(), at: z.string() }).optional(),
  /**
   * The acceptance lines this run's agent reported done, each with the commit its checkout was at
   * (absent when unknown or with uncommitted changes): the agent's assertion, not a check.
   */
  claims: z.array(z.object({ line: z.string(), at: z.string(), sha: z.string().optional() })).optional().catch(undefined),
  /** The commit the run's checkout was at when its agent left the handoff with this time. */
  handoffSha: z.object({ at: z.string(), sha: z.string() }).optional().catch(undefined),
  /** The checkouts the run's sub-agents worked in, kept past their agents: their PR/MRs are the card's (tracker/card-prs.ts). */
  subCheckouts: z.array(subCheckoutSchema).optional(),
  /** The run had more sub-agents than are followed. */
  subAgentsCut: z.boolean().optional(),
  /** The card's PR/MRs of every repository as last read: one seen open is not forgotten over a restart. */
  // A value that cannot be read is dropped: it never costs the whole file.
  cardPrs: z.array(cardPrSchema).optional().catch(undefined),
  /** What Paseo last reported the agent runs with: its current mode and its effective effort ids. */
  reported: z.object({ modeId: z.string().optional(), effortId: z.string().optional(), providerId: z.string().optional(), modelId: z.string().optional() }).optional(),
  /** A hash of the instructions the agent was started with (server/recovery/instructions.ts); absent in runs started before it was kept and tracked ones. */
  instructions: z.string().optional(),
  /** The consult pilot the run was started under (server/runner/pilot.ts): what it pinned, to be set against what Paseo reports. */
  pilot: z.object({ consult: z.literal("manual"), provider: z.string(), model: z.string(), effort: z.string() }).optional(),
});
export type RunRecord = z.output<typeof runSchema>;

const fileSchema = z.object({ version: z.literal(1), runs: z.array(runSchema) });

export class RunStore {
  readonly runs = new Map<string, RunRecord>();
  readonly movedAside: string | undefined;
  /**
   * Told of every activity change, after the run holds it and before runs.json is saved (the task
   * events, server/events.ts). A listener that throws is reported and the run is saved all the same.
   */
  onActivity: ((run: RunRecord, previous: Activity) => void) | undefined;
  onActivityError: ((error: unknown) => void) | undefined;
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
    const read = readJsonFile(path, fileSchema, () => ({ version: 1 as const, runs: [] }));
    for (const run of read.value.runs) this.runs.set(run.run_id, run);
    this.movedAside = read.movedAside;
  }

  save(): void {
    writeJsonFile(this.path, { version: 1, runs: [...this.runs.values()] });
  }

  put(run: RunRecord): void {
    this.runs.set(run.run_id, run);
    this.save();
  }

  /**
   * The run of this machine whose agent this is: the newest of them (the later one on a tie). A workspace tracked again after
   * its run ended keeps its agent, so an older, ended run may carry the same agent id.
   */
  byAgent(agentId: string): RunRecord | undefined {
    let newest: RunRecord | undefined;
    for (const run of this.runs.values()) if (run.agentId === agentId && (!newest || run.started >= newest.started)) newest = run;
    return newest;
  }

  /** The run of this machine in this workspace, adopted or started, newest first. */
  byWorkspace(workspaceId: string): RunRecord[] {
    return [...this.runs.values()]
      .filter((run) => run.workspaceId === workspaceId || run.attempts.some((a) => a.workspaceId === workspaceId))
      .sort((a, b) => b.started.localeCompare(a.started));
  }

  remove(runId: string): void {
    if (this.runs.delete(runId)) this.save();
  }

  /** The latest run of a task started on this machine. */
  byTask(task: string): RunRecord | undefined {
    let latest: RunRecord | undefined;
    for (const run of this.runs.values()) if (run.task === task && (!latest || run.started > latest.started)) latest = run;
    return latest;
  }

  setActivity(run: RunRecord, activity: Activity, at: string, extra: Partial<Pick<RunRecord, "waitingFor" | "waitingKind" | "lastMessage" | "error">> = {}): void {
    const previous = run.activity;
    run.activity = activity;
    run.activityAt = at;
    if (activity !== "needs_input") {
      delete run.waitingFor;
      delete run.waitingKind;
    }
    // A new turn: what the agent said it waited on is over.
    if (activity === "working" && previous !== "working") delete run.waitingOn;
    for (const [key, value] of Object.entries(extra) as [keyof typeof extra, RunRecord[keyof typeof extra]][]) {
      if (value === undefined) delete run[key];
      else Object.assign(run, { [key]: value });
    }
    try {
      this.onActivity?.(run, previous);
    } catch (error) {
      this.onActivityError?.(error);
    }
    this.save();
  }
}
