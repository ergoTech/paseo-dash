import type { RpcOutput } from "@getpaseo/plugin";
import { z } from "zod";
import type { Task } from "../../shared/model.ts";
import { RECOVERY_MODES, type RecoveryMode, type recoveryCancelRpc, type recoveryReadRpc, type recoverySetRpc } from "../../shared/recovery.ts";
import { redactSecrets } from "../agent-tools/redact.ts";
import { agentHold } from "../api/start-verdict.ts";
import type { Dashboard } from "../dashboard.ts";
import { readJsonFile, writeJsonFile } from "../json-file.ts";
import { resetFrom } from "../rate-limit.ts";
import type { RunRecord } from "../runner/runs.ts";
import { PARENT_AGENT_LABEL } from "../wait.ts";
import { activityOf } from "../tracker/tracker.ts";
import { type FailureClass, failureClass } from "./classes.ts";
import { instructionsHash } from "./instructions.ts";

/**
 * Bounded recovery, a pilot (JOBBY-TZ86R). Off until the owner turns it on for this Mac. It never
 * creates an agent, a workspace or a claim: the only action is one "continue" message to the agent a
 * run already has, after its turn failed on a confirmed transient error (classes.ts).
 *
 * - A retry needs every check to pass right before the message; whatever cannot be read holds it.
 * - The attempt is written before the message is sent. A send with no clear answer, or one the plugin
 *   stopped in the middle of, is never repeated: the run goes back to the owner.
 * - At most MAX_ATTEMPTS per run, none sent later than MAX_DELAY_MS after its failure.
 * - A canceled run, or one returned to the owner after a retry was sent, stays so for good; one
 *   returned with nothing sent is judged again when the mode is set to `continue`.
 *
 * The state is this Mac's (plugin-data/dashboard/recovery.json); only the Mac that holds the run's
 * record can retry it.
 */

export const MAX_ATTEMPTS = 3;
/** The wait before each attempt after a lost connection. */
export const CONNECTION_DELAYS_MS = [2, 10, 30].map((min) => min * 60_000);
/** No retry is sent later than this after its failure. */
export const MAX_DELAY_MS = 6 * 3_600_000;
/** A usage limit's retry is this long after the reset its error names. */
const AFTER_RESET_MS = 60_000;
const CHILDREN = 20;
const NOTE_CHARS = 300;

const CLASS_SAID: Record<FailureClass, string> = { usage_limit: "a usage limit", connection: "a lost connection" };

const entrySchema = z.object({
  run_id: z.string(),
  kind: z.enum(["usage_limit", "connection"]),
  /** The failure this entry answers (the run's activityAt then). */
  failedAt: z.string(),
  attempts: z.number().int().min(0),
  due: z.string(),
  /**
   * `pending`: a retry is due at `due`. `sending`: the message is on its way. `idle`: nothing is
   * scheduled until a new failure. `canceled` and `owner` are final.
   */
  state: z.enum(["pending", "sending", "idle", "canceled", "owner"]),
  /** When the last message was sent. */
  sentAt: z.string().optional(),
  /** A turn began since then. Until one does, a failure reported again is the one already retried. */
  turned: z.boolean().optional(),
  /** Why it is held or was returned to the owner; "" when nothing holds it. */
  why: z.string(),
});
export type RecoveryEntry = z.output<typeof entrySchema>;

const fileSchema = z.object({ version: z.literal(1), mode: z.enum(RECOVERY_MODES), entries: z.array(entrySchema) });

/** Not now (`wait`), or not by this pilot at all (`never`). */
type Refusal = { wait: string } | { never: string };

interface AgentSnapshot {
  status?: string | null;
  pendingPermissions?: unknown[] | null;
  archivedAt?: string | null;
  workspaceId?: string | null;
  updatedAt?: string | null;
  lastUserMessageAt?: string | null;
  attentionReason?: string | null;
}

const short = (text: string) => {
  const flat = redactSecrets(text).text.replace(/\s+/g, " ").trim();
  return flat.length <= NOTE_CHARS ? flat : `${flat.slice(0, NOTE_CHARS - 1)}…`;
};
const clock = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

export function continueMessage(kind: FailureClass, attempt: number): string {
  return `Your previous turn ended early on ${CLASS_SAID[kind]}. Continue the task from where you stopped. First check what was already done, so that no step is repeated. (Automatic retry ${attempt} of ${MAX_ATTEMPTS} by Paseo Dash.)`;
}

export class Recovery {
  private file: z.output<typeof fileSchema>;
  private current: Promise<void> | undefined;
  /** Where an unreadable file was moved; the pilot then starts off, its counts and cancellations lost. */
  readonly movedAside: string | undefined;
  private readonly dashboard: Dashboard;
  private readonly path: string;
  /** A test sets its own clock. */
  now: () => Date = () => new Date();

  constructor(dashboard: Dashboard, path: string) {
    this.dashboard = dashboard;
    this.path = path;
    // A file that cannot be read starts as off.
    const read = readJsonFile(path, fileSchema, () => ({ version: 1 as const, mode: "off" as const, entries: [] }));
    this.file = read.value;
    this.movedAside = read.movedAside;
    // The plugin stopped while a message was on its way: whether it arrived is not known.
    let interrupted = false;
    for (const entry of this.file.entries) {
      if (entry.state !== "sending") continue;
      Object.assign(entry, { state: "owner", why: "the plugin stopped while the retry was being sent: it may or may not have arrived" });
      interrupted = true;
    }
    if (interrupted) this.save();
  }

  private save(): void {
    writeJsonFile(this.path, this.file);
  }

  get mode(): RecoveryMode {
    return this.file.mode;
  }

  setMode(mode: RecoveryMode): void {
    this.file.mode = mode;
    // What was given up with nothing sent (a proposal's run too) is judged again now.
    if (mode === "continue") this.file.entries = this.file.entries.filter((e) => e.state !== "owner" || e.attempts > 0);
    this.save();
  }

  entry(runId: string): RecoveryEntry | undefined {
    return this.file.entries.find((e) => e.run_id === runId);
  }

  /** Cancels the run's retries for good; false when it has none to cancel. A message already on its way still arrives. */
  cancel(runId: string): boolean {
    if (!this.cancellable(runId)) return false;
    Object.assign(this.entry(runId)!, { state: "canceled", why: "canceled by you" });
    this.save();
    return true;
  }

  /** A turn of the run's agent began: what was pending answered an earlier failure. */
  turnStarted(runId: string): void {
    const entry = this.entry(runId);
    if (!entry || entry.state === "canceled" || entry.state === "owner") return;
    if (entry.state === "pending") Object.assign(entry, { state: "idle", why: "" });
    // Also while the message is still being sent: its turn may start before the send is answered.
    entry.turned = true;
    this.save();
  }

  /** What the task screen says about the run's retry; "" while the pilot is off. */
  line(runId: string): string {
    const entry = this.entry(runId);
    if (!entry || this.file.mode === "off") return "";
    const cause = CLASS_SAID[entry.kind];
    const tried = `${entry.attempts} of ${MAX_ATTEMPTS} retries used`;
    if (entry.state === "canceled") return `Automatic retry canceled; ${tried}.`;
    if (entry.state === "owner") return `No more automatic retries, it is yours: ${entry.why} (${tried}).`;
    if (entry.state === "sending") return `A retry is being sent (${tried}).`;
    if (entry.state === "idle") return entry.sentAt ? `A retry was sent at ${clock(entry.sentAt)} (${tried}).` : "";
    const attempt = `attempt ${entry.attempts + 1} of ${MAX_ATTEMPTS}`;
    const held = entry.why ? ` Held: ${entry.why}.` : "";
    return this.file.mode === "propose"
      ? `Proposed retry, nothing is sent: a "continue" message to this chat after ${clock(entry.due)}, for ${cause} (${attempt}).${held}`
      : `Retry for ${cause} after ${clock(entry.due)} (${attempt}).${held}`;
  }

  /** Not final yet: also between a sent retry and the next failure, so the next one can be stopped. */
  cancellable(runId: string): boolean {
    const state = this.entry(runId)?.state;
    return this.file.mode !== "off" && (state === "pending" || state === "sending" || state === "idle");
  }

  /** One pass after a sync of the plans: at most one message. A pass asked for meanwhile is that one. */
  pass(): Promise<void> {
    if (this.current) return this.current;
    if (this.file.mode === "off" || !this.dashboard.owner || !this.dashboard.paseo || !this.dashboard.runs) return Promise.resolve();
    this.current = this.check().finally(() => (this.current = undefined));
    return this.current;
  }

  private async check(): Promise<void> {
    this.note();
    for (const entry of [...this.file.entries]) {
      if (entry.state !== "pending" || Date.parse(entry.due) > this.now().getTime()) continue;
      if (await this.retry(entry)) return;
    }
  }

  /** Brings the entries up to the runs as they are now: new failures, and ones that are over. */
  private note(): void {
    const runs = this.dashboard.runs!.runs;
    const before = JSON.stringify(this.file.entries);
    this.file.entries = this.file.entries.filter((e) => runs.has(e.run_id));
    for (const run of runs.values()) {
      const entry = this.entry(run.run_id);
      const kind = run.activity === "failed" ? failureClass(run.error) : undefined;
      if (!kind) {
        // Another failure, or none any more: nothing is scheduled for it.
        if (entry?.state === "pending") Object.assign(entry, { state: "idle", why: "" });
        continue;
      }
      if (run.claim !== "won" || this.dashboard.isLive(run) !== true) continue;
      // A later event of the same failure changes nothing while its retry is pending.
      // Nor does one repeated after the send, before any turn began.
      if (entry && (entry.state !== "idle" || run.activityAt <= (entry.sentAt ?? entry.failedAt) || (entry.sentAt && !entry.turned))) continue;
      const next = this.schedule(run, kind, entry?.attempts ?? 0);
      if (entry) Object.assign(entry, next);
      else this.file.entries.push(next);
    }
    if (JSON.stringify(this.file.entries) !== before) this.save();
  }

  private schedule(run: RunRecord, kind: FailureClass, attempts: number): RecoveryEntry {
    const failed = new Date(run.activityAt);
    const base = { run_id: run.run_id, kind, failedAt: run.activityAt, attempts, due: run.activityAt, why: "" };
    const owner = (why: string): RecoveryEntry => ({ ...base, state: "owner", why });
    if (attempts >= MAX_ATTEMPTS) return owner(`${MAX_ATTEMPTS} retries did not get through`);
    let due: number;
    if (kind === "usage_limit") {
      const reset = resetFrom(run.error, failed);
      if (!reset) return owner("the limit's reset time could not be read from the error");
      due = reset.getTime() + AFTER_RESET_MS;
    } else due = failed.getTime() + CONNECTION_DELAYS_MS[attempts]!;
    if (due - failed.getTime() > MAX_DELAY_MS) return owner(`the retry would be more than ${MAX_DELAY_MS / 3_600_000} h after the failure`);
    return { ...base, due: new Date(due).toISOString(), state: "pending" };
  }

  private task(run: RunRecord): Task | undefined {
    const entity = this.dashboard.spaces.get(run.space)?.sync.plan.entities.get(run.task)?.entity;
    return entity?.type === "task" ? entity : undefined;
  }

  /** What the plan, the run record and this Mac's settings say against a retry. Reads nothing outside memory. */
  private refusal(run: RunRecord | undefined): Refusal | undefined {
    if (!run) return { never: "the run's record is gone" };
    const attempt = run.attempts.at(-1);
    if (run.adopted) return { never: "the workspace was tracked, not started by Paseo Dash" };
    if (!run.agentId || !attempt || attempt.state !== "done" || attempt.unclear) return { never: "it is not certain which agent its start made" };
    if (run.claim !== "won") return { never: "its claim is not decided" };
    if (run.pilot) return { never: "a consult run goes on only from your own answer" };
    if (run.waitingOn?.kind === "user") return { never: "its agent said it waits for you" };
    if (run.stop || run.stoppedAt || run.workspaceArchivedAt) return { never: "its agent was stopped or its workspace archived" };
    if (run.activity !== "failed" || !failureClass(run.error)) return { wait: "its turn is not failed on a transient error now" };
    if (this.dashboard.holds(run) !== true) return { wait: "the plan does not say that this run holds the task" };
    const entry = this.dashboard.spaces.get(run.space)!;
    const loaded = entry.sync.plan.entities.get(run.task)!;
    const task = this.task(run)!;
    if (task.status !== "in_progress") return { wait: `the task is ${task.status}` };
    if (/^blocked\b/.test(task.progress_note ?? "")) return { never: "its agent reported the task blocked" };
    const held = agentHold(this.dashboard, entry.sync.plan, task);
    if (held) return { wait: held };
    if (!run.instructions) return { never: "the instructions it started with were not recorded" };
    if (instructionsHash(entry.sync.root, loaded) !== run.instructions) return { never: "the task's instructions changed after its start" };
    const project = task.project ?? "";
    const autopilot = this.dashboard.autopilot;
    if (autopilot?.pausedFlag(run.space, task.id) || autopilot?.lineFlag(run.space, project)?.paused) return { wait: "the autopilot is paused for it" };
    const queue = this.dashboard.queue?.store;
    if (queue && (queue.state().paused || queue.state().projects.some((p) => p.space === run.space && p.project === project && p.paused))) return { wait: "the managed queue of its project is paused" };
    return undefined;
  }

  /** What Paseo says now against a retry: only an idle, open agent in the run's own workspace takes one. */
  private async agentRefusal(run: RunRecord, failedAt: string): Promise<Refusal | undefined> {
    const paseo = this.dashboard.paseo!;
    try {
      const read = await paseo.agents.ref(run.agentId!).refresh();
      const agent = read?.agent as AgentSnapshot | undefined;
      if (!agent || agent.archivedAt) return { never: "its agent is archived or gone" };
      if (agent.workspaceId !== run.workspaceId) return { never: "its agent is not in the run's workspace" };
      // A failure Paseo's hook missed is dated when it was noticed; the agent's own last change is older.
      if (agent.updatedAt && this.now().getTime() - Date.parse(agent.updatedAt) > MAX_DELAY_MS) return { never: `its agent has not changed for more than ${MAX_DELAY_MS / 3_600_000} h` };
      if (agent.pendingPermissions?.length || agent.attentionReason === "permission") return { never: "its agent asks you something" };
      if (agent.status !== "idle" && agent.status !== "error") return { wait: `its agent is ${agent.status ?? "in an unknown state"}` };
      if (agent.lastUserMessageAt === undefined) return { wait: "Paseo does not say when its chat was last written to" };
      if (agent.lastUserMessageAt && Date.parse(agent.lastUserMessageAt) > Date.parse(failedAt)) return { never: "someone wrote to its chat after the failure" };
      // Its sub-agents and theirs: one at work under an idle one counts.
      const parents = [run.agentId!];
      let children = 0;
      for (const parent of parents) {
        const listed = (await paseo.agents.list({ filter: { labels: { [PARENT_AGENT_LABEL]: parent }, includeBackground: true }, page: { limit: CHILDREN } } as never)) as {
          entries?: { agent?: AgentSnapshot & { id?: string } }[];
          pageInfo?: { hasMore?: boolean };
        };
        children += listed.entries?.length ?? 0;
        if (!listed.entries || listed.pageInfo?.hasMore || children > CHILDREN) return { wait: "its sub-agents could not all be read" };
        for (const { agent: child } of listed.entries) {
          if (!child || child.archivedAt) continue;
          const state = activityOf(child as Parameters<typeof activityOf>[0]).activity;
          if (state === "working" || state === "launching" || state === "needs_input") return { wait: "a sub-agent of it is at work or asks something" };
          if (child.id && !parents.includes(child.id)) parents.push(child.id);
        }
      }
      if (this.dashboard.follower.runningSubAgents(run.run_id)) return { wait: "a sub-agent of it is at work" };
    } catch (error) {
      return { wait: `Paseo could not be read: ${String((error as Error)?.message ?? error)}` };
    }
    return undefined;
  }

  /** Records why a due entry was not sent. */
  private refuse(entry: RecoveryEntry, refusal: Refusal): void {
    if (entry.state !== "pending") return;
    // A proposal only says it: nothing it finds ends the run's eligibility.
    if ("never" in refusal && this.file.mode === "continue") Object.assign(entry, { state: "owner", why: short(refusal.never) });
    else entry.why = short("never" in refusal ? refusal.never : refusal.wait);
    this.save();
  }

  /** True when a message was sent or tried: the pass does no more. */
  private async retry(entry: RecoveryEntry): Promise<boolean> {
    // Too long after the failure (held, the pilot off or only proposing, this Mac asleep): not acted on.
    if (this.now().getTime() - Date.parse(entry.failedAt) > MAX_DELAY_MS) {
      const said = `more than ${MAX_DELAY_MS / 3_600_000} h since the failure`;
      if (this.file.mode === "continue") Object.assign(entry, { state: "owner", why: short(entry.why ? `${said}: ${entry.why}` : said) });
      else entry.why = `it would not be sent, ${said}`;
      this.save();
      return false;
    }
    const run = this.dashboard.runs!.runs.get(entry.run_id);
    const hooks = this.dashboard.tracker.hooksSeen(entry.run_id);
    // The plan as origin has it now: another machine may have released or restarted the task.
    const space = run && this.dashboard.spaces.get(run.space);
    if (space) {
      const error = await space.sync.sync().then(() => space.sync.state.error, (e: unknown) => String((e as Error)?.message ?? e));
      if (error) return this.refuse(entry, { wait: `the plan could not be fetched: ${error}` }), false;
    }
    const local = this.refusal(run);
    if (local) return this.refuse(entry, local), false;
    const seen = await this.agentRefusal(run!, entry.failedAt);
    if (seen) return this.refuse(entry, seen), false;
    // Only reading: a proposal is never sent, and no usage limit hold is started for it.
    if (this.file.mode !== "continue") {
      entry.why = "";
      this.save();
      return false;
    }
    const quota = await this.dashboard.autopilot!.recoveryHold(run!);
    if (quota) return this.refuse(entry, { wait: quota }), false;
    // The reads took time: the settings, the claim and the hooks are asked again, and nothing is
    // awaited between these answers and the message.
    if (this.file.mode !== "continue" || entry.state !== "pending" || this.dashboard.tracker.hooksSeen(entry.run_id) !== hooks) return false;
    const still = this.refusal(run);
    if (still) return this.refuse(entry, still), false;
    Object.assign(entry, { state: "sending", attempts: entry.attempts + 1, sentAt: this.now().toISOString(), turned: false, why: "" });
    this.save();
    try {
      // Queued, never interrupting: a turn that began meanwhile is not cut. The 0.13 SDK's type has no
      // "queue"; a host that does not take it refuses the message, and the run goes back to the owner.
      const agent = this.dashboard.paseo!.agents.ref(run!.agentId!);
      await agent.send(continueMessage(entry.kind, entry.attempts), { activeTurnBehavior: "queue", messageId: `dashboard-recovery:${entry.run_id}:${entry.attempts}` } as never);
      // Canceled while it was on its way: it stays canceled.
      if (this.entry(entry.run_id)?.state === "sending") entry.state = "idle";
      console.error(`dashboard: recovery sent retry ${entry.attempts} to the agent of ${run!.task}`);
    } catch (error) {
      if (this.entry(entry.run_id)?.state === "sending") Object.assign(entry, { state: "owner", why: short(`sending the retry failed, and it may or may not have arrived: ${String((error as Error)?.message ?? error)}`) });
      console.error(`dashboard: recovery for ${run!.task}: sending failed: ${short(String((error as Error)?.message ?? error))}`);
    }
    this.save();
    return true;
  }
}

export function readRecovery(dashboard: Dashboard): RpcOutput<typeof recoveryReadRpc> {
  if (!dashboard.recovery) return { mode: "off", error: dashboard.ownerReason || "Paseo Dash has not started" };
  return { mode: dashboard.recovery.mode, error: "" };
}

export function setRecovery(dashboard: Dashboard, mode: RecoveryMode): RpcOutput<typeof recoverySetRpc> {
  if (!dashboard.recovery) return { ok: false, error: dashboard.ownerReason || "Paseo Dash has not started" };
  dashboard.recovery.setMode(mode);
  void dashboard.recovery.pass().catch(() => undefined);
  return { ok: true, error: "" };
}

export function cancelRecovery(dashboard: Dashboard, id: string): RpcOutput<typeof recoveryCancelRpc> {
  if (!dashboard.recovery) return { ok: false, error: dashboard.ownerReason || "Paseo Dash has not started" };
  const run = dashboard.runs?.byTask(id.trim().toUpperCase());
  if (!run || !dashboard.recovery.cancel(run.run_id)) return { ok: false, error: `No automatic retry is scheduled for ${id}.` };
  return { ok: true, error: "" };
}
