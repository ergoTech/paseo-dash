import type { PaseoApi } from "../paseo.ts";
import type { PluginLifecycleRegistration } from "@getpaseo/plugin/server";
import { onHook } from "../hooks.ts";
import { redactSecrets } from "../agent-tools/redact.ts";
import type { Activity, RunRecord, RunStore, WaitingKind } from "../runner/runs.ts";
import { stopUnresolved } from "../runner/stop.ts";
import type { TokenCounts } from "../../shared/health.ts";

/**
 * What this machine's task agents are doing (05-architecture.md, Tracking progress: 1. Paseo
 * lifecycle). Hooks are best effort and never replayed, so a reconciliation from the agents' own
 * snapshots runs on start and on a timer. Only agents of runs this plugin started are tracked;
 * hooks update memory and enqueue work, they never wait on git or the network.
 */

export interface TrackerOptions {
  runs: () => RunStore | undefined;
  paseo: () => PaseoApi | undefined;
  attach: (paseo: PaseoApi) => void;
  /** Whether the plan still holds the run; a run it no longer holds is not reconciled any more. */
  isLive?: (run: RunRecord) => boolean | undefined;
  /** Called when a turn starts, outside the hook, with the agent's cwd: its timeline is followed (follow.ts). */
  onTurnStarted?: (run: RunRecord, cwd: string) => void;
  /** Called in a reconcile pass for a run whose agent is still there, with its cwd. */
  onAgentSeen?: (run: RunRecord, cwd: string) => void;
  /** Called after each reconcile pass. */
  onReconciled?: () => void;
  /** Called after a turn ended, outside the hook: the turn may have opened or merged a PR/MR. */
  onTurnEnded?: (run: RunRecord) => void;
  /** Called after a turn's reply was read into `lastMessage` (the finished event's summary). */
  onLastMessage?: (run: RunRecord) => void;
  /** Called after a run's workspace was archived, outside the hook: its PR/MR or "landed" is read again. */
  onWorkspaceArchived?: (run: RunRecord) => void;
  /** Called for each live tracked run on a trunk in a reconcile pass: its workspace may be archived meanwhile. */
  onReconcileTrunk?: (run: RunRecord) => void;
  /** Called after a run's agent closed or was archived, outside the hook: its chat is read again. */
  onChatChanged?: (run: RunRecord) => void;
  /** A run of this machine whose task the plan no longer holds for it (released, finished, taken over). */
  onRunOver?: (run: RunRecord) => Promise<void> | void;
  /** A run whose agent's stop nothing has confirmed: it is checked, never sent again. */
  onUnresolvedStop?: (run: RunRecord) => Promise<void> | void;
  now?: () => Date;
  log?: (message: string) => void;
  reconcileEveryMs?: number;
}

const LAST_MESSAGE_CHARS = 600;
const RECONCILE_MS = 180_000;
/** Changes kept per run for the health read, the newest. */
export const RUN_EVENTS = 8;

/** What this Mac last heard about a run's agent. In memory only: after a reload nothing is known until read. */
export interface RunSignal {
  /** When Paseo last answered about the agent, by a snapshot or a hook (ms). */
  okAt?: number;
  /** When its last hook arrived (ms). */
  hookAt?: number;
  /** Why the reads fail now; absent once one succeeds. */
  error?: string;
  /** The usage counters the latest snapshot reported; absent when it reported none. */
  tokens?: TokenCounts;
}

/** Only the counters Paseo reported, each a plain count: a missing one is not zero. */
export function tokensOf(usage: unknown): TokenCounts | undefined {
  const source = (usage ?? {}) as Record<string, unknown>;
  const names = [
    ["input", "inputTokens"],
    ["cached", "cachedInputTokens"],
    ["output", "outputTokens"],
    ["contextUsed", "contextWindowUsedTokens"],
    ["contextMax", "contextWindowMaxTokens"],
    ["costUsd", "totalCostUsd"],
  ] as const;
  const found: TokenCounts = {};
  for (const [name, key] of names) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) found[name] = value;
  }
  return Object.keys(found).length ? found : undefined;
}
const WAITING_FOR_CHARS = 200;

type PermissionRequest = {
  title?: string;
  name?: string;
  kind?: string;
  description?: string;
  detail?: { type?: string; command?: string } | null;
  input?: { description?: unknown; questions?: unknown } | null;
};

type Extra = Partial<Pick<RunRecord, "waitingFor" | "waitingKind" | "error" | "lastMessage">>;

/** Paseo's kind `question`: the agent asks the user (Claude's AskUserQuestion, Codex's request_user_input). */
export function waitingKindOf(request: PermissionRequest): WaitingKind {
  return request.kind === "question" ? "question" : "permission";
}

/**
 * The questions of a question request by name, as God Mode names them: one question by its header
 * and text ("Release: Ship today?"), several by their count and headers ("2 questions: Release,
 * Daemon"). Empty when the request carries no questions.
 */
function questionsText(request: PermissionRequest): string {
  const questions = request.kind === "question" && Array.isArray(request.input?.questions) ? (request.input.questions as unknown[]) : [];
  const said = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const header = (q: unknown) => said((q as { header?: unknown } | null)?.header);
  if (questions.length === 1) return [header(questions[0]), said((questions[0] as { question?: unknown } | null)?.question)].filter(Boolean).join(": ");
  if (questions.length > 1) {
    const headers = questions.map(header).filter(Boolean);
    return `${questions.length} questions${headers.length ? `: ${headers.join(", ")}` : ""}`;
  }
  return "";
}

/**
 * A request as the user hears it: the questions it asks, the command a shell request runs ("asks to
 * run: npm test"), else its title, else the tool and what it says it does.
 */
export function describeRequest(request: PermissionRequest): string {
  const said = typeof request.input?.description === "string" ? request.input.description : request.description;
  const text =
    questionsText(request) ||
    (request.detail?.command ? `asks to run: ${request.detail.command}` : "") ||
    request.title ||
    [request.name, said].filter(Boolean).join(": ") ||
    [request.kind, request.name].filter(Boolean).join(" ") ||
    "a permission";
  // Redacted before the cut, so no half of a token is left for a later reader's redaction to miss.
  const flat = redactSecrets(text).text.replace(/\s+/g, " ").trim();
  return flat.length <= WAITING_FOR_CHARS ? flat : `${flat.slice(0, WAITING_FOR_CHARS - 1)}…`;
}

interface AgentSnapshot {
  status?: string | null;
  pendingPermissions?: PermissionRequest[] | null;
  archivedAt?: string | null;
  lastError?: string | { message?: string } | null;
}

/** The fields of Paseo's agent snapshot that say how the agent runs. */
interface AgentSettingsSnapshot {
  currentModeId?: string | null;
  thinkingOptionId?: string | null;
  effectiveThinkingOptionId?: string | null;
  provider?: string | null;
  model?: string | null;
  runtimeInfo?: { model?: string | null } | null;
}

/**
 * The mode and effort a snapshot reports, and with `withModel` its provider and model; undefined when it
 * reports none of them.
 */
export function reportedSettings(agent: AgentSettingsSnapshot, withModel = true): { modeId?: string; effortId?: string; providerId?: string; modelId?: string } | undefined {
  const modeId = agent.currentModeId || undefined;
  const effortId = agent.effectiveThinkingOptionId || agent.thinkingOptionId || undefined;
  const providerId = withModel ? agent.provider || undefined : undefined;
  const modelId = withModel ? agent.runtimeInfo?.model || agent.model || undefined : undefined;
  if (!modeId && !effortId && !providerId && !modelId) return undefined;
  return { ...(modeId ? { modeId } : {}), ...(effortId ? { effortId } : {}), ...(providerId ? { providerId } : {}), ...(modelId ? { modelId } : {}) };
}

/** The activity an agent's snapshot shows. */
export function activityOf(agent: AgentSnapshot): { activity: Activity; waitingFor?: string; waitingKind?: WaitingKind; error?: string } {
  if (agent.archivedAt) return { activity: "stopped" };
  const pending = agent.pendingPermissions ?? [];
  if (pending.length) return { activity: "needs_input", waitingFor: describeRequest(pending[0]!), waitingKind: waitingKindOf(pending[0]!) };
  switch (agent.status) {
    case "running":
    case "initializing":
      return { activity: "working" };
    case "idle":
      return { activity: "waiting" };
    case "error": {
      const error = typeof agent.lastError === "string" ? agent.lastError : agent.lastError?.message;
      return { activity: "failed", error: error ?? "the agent stopped with an error" };
    }
    case "closed":
      return { activity: "stopped" };
    default:
      return { activity: "working" };
  }
}

export class Tracker {
  private readonly options: TrackerOptions;
  private timer: ReturnType<typeof setInterval> | undefined;
  private reconciling = false;
  /** Hook events per run, so a reconcile pass never writes an older snapshot over a newer hook. */
  private readonly hookCount = new Map<string, number>();
  readonly signals = new Map<string, RunSignal>();
  private readonly events = new Map<string, { at: number; text: string }[]>();
  /** When the timer last ran a pass; 0 while it is not running. */
  private tickAt = 0;

  constructor(options: TrackerOptions) {
    this.options = options;
  }

  private stamp(): string {
    return (this.options.now ?? (() => new Date()))().toISOString();
  }

  private run(agentId: string): RunRecord | undefined {
    return this.options.runs()?.byAgent(agentId);
  }

  private set(run: RunRecord, activity: Activity, extra: Extra = {}): void {
    if (run.activity !== activity) this.note(run.run_id, `${run.activity} → ${activity}`);
    this.options.runs()?.setActivity(run, activity, this.stamp(), extra);
  }

  private time(): number {
    return (this.options.now ?? (() => new Date()))().getTime();
  }

  private note(runId: string, text: string): void {
    const events = [...(this.events.get(runId) ?? []), { at: this.time(), text }];
    this.events.set(runId, events.slice(-RUN_EVENTS));
  }

  eventsOf(runId: string): { at: number; text: string }[] {
    return this.events.get(runId) ?? [];
  }

  /** Paseo answered about the run's agent. */
  private heard(runId: string, more: Partial<RunSignal> = {}): void {
    const { error, ...known } = this.signals.get(runId) ?? {};
    if (error) this.note(runId, "its agent is read again");
    this.signals.set(runId, { ...known, ...more, okAt: this.time() });
  }

  /** A read failed: recorded and no more. Nothing is stopped, started or changed on it. */
  private unheard(runId: string, error: string): void {
    const known = this.signals.get(runId) ?? {};
    if (!known.error) this.note(runId, `reading its agent failed: ${error}`);
    this.signals.set(runId, { ...known, error });
  }

  /** When the next pass reads this run's agent; undefined when none is planned. */
  nextCheckAt(run: RunRecord, now = this.time()): number | undefined {
    if (!this.tickAt || !run.agentId) return undefined;
    const read = run.activity !== "stopped" && run.activity !== "launching" && this.options.isLive?.(run) !== false;
    const next = this.tickAt + (this.options.reconcileEveryMs ?? RECONCILE_MS);
    // A time already past means a pass is stuck: none is promised.
    return (read || stopUnresolved(run)) && next >= now ? next : undefined;
  }

  /** A hook's change: counted, so a reconcile pass that read before it does not undo it. */
  private hooked(run: RunRecord, activity: Activity, extra: Extra = {}): void {
    this.hookCount.set(run.run_id, (this.hookCount.get(run.run_id) ?? 0) + 1);
    this.heard(run.run_id, { hookAt: this.time() });
    this.set(run, activity, extra);
  }

  /** How many hook changes the run has had: a snapshot read across a change of this number is stale. */
  hooksSeen(runId: string): number {
    return this.hookCount.get(runId) ?? 0;
  }

  /** Registers the lifecycle hooks; each returns its unsubscribe, collected for cleanup. */
  register(server: PluginLifecycleRegistration): (() => void)[] {
    const hook =
      <E extends { agent: { id: string } }>(fn: (run: RunRecord, event: E) => void) =>
      (event: E, context: { paseo: PaseoApi }) => {
        this.options.attach(context.paseo);
        const run = this.run(event.agent.id);
        if (run) fn(run, event);
      };
    return [
      // A new turn's reply is not known yet; the previous one is not shown as if it were.
      onHook(
        server,
        "agent.turn_started",
        hook((run, event: { agent: { id: string; cwd?: string } }) => {
          this.hooked(run, "working", { lastMessage: undefined });
          const cwd = event.agent.cwd;
          // Outside the hook: following subscribes and refetches, and hooks must not wait on the daemon.
          if (cwd) setTimeout(() => this.options.onTurnStarted?.(run, cwd), 0);
        }),
      ),
      onHook(
        server,
        "agent.permission_requested",
        hook((run, event: { agent: { id: string }; request: PermissionRequest }) =>
          this.hooked(run, "needs_input", { waitingFor: describeRequest(event.request), waitingKind: waitingKindOf(event.request) }),
        ),
      ),
      onHook(server, "agent.permission_resolved", hook((run) => this.hooked(run, "working"))),
      onHook(
        server,
        "agent.turn_ended",
        hook((run, event: { agent: { id: string }; outcome: { kind: string; error?: { message: string } } }) => {
          if (event.outcome.kind === "failed") this.hooked(run, "failed", { error: event.outcome.error?.message ?? "the turn failed" });
          else this.hooked(run, "waiting");
          // Read outside the hook: hooks must not wait on the daemon.
          setTimeout(() => {
            void this.readLastMessage(run).catch((e: unknown) => this.log(`last message of ${run.run_id}: ${(e as Error).message}`));
            this.options.onTurnEnded?.(run);
          }, 0);
        }),
      ),
      onHook(server, "agent.closed", hook((run) => this.closed(run))),
      onHook(server, "agent.archived", hook((run) => this.closed(run))),
      onHook(server, "workspace.archived", (event, context) => {
        this.options.attach(context.paseo);
        for (const run of this.options.runs()?.runs.values() ?? []) {
          // A failed start archives its own stray workspace; its reason, not "stopped", is what stays.
          if (run.workspaceId !== event.workspace.id) continue;
          if (!run.workspaceArchivedAt) {
            run.workspaceArchivedAt = new Date().toISOString();
            this.options.runs()?.save();
          }
          // A tracked workspace may have no agent; it stops all the same.
          if ((run.agentId || run.adopted) && run.activity !== "stopped" && run.activity !== "failed") this.hooked(run, "stopped");
          if (run.agentId || run.adopted) setTimeout(() => this.options.onWorkspaceArchived?.(run), 0);
        }
      }),
    ];
  }

  /** The run's agent closed or was archived: `stopped`, and what became of its chat is read. */
  private closed(run: RunRecord): void {
    this.hooked(run, "stopped");
    setTimeout(() => this.options.onChatChanged?.(run), 0);
  }

  private log(message: string): void {
    this.options.log?.(message);
  }

  /**
   * A run recorded as stopped whose agent Paseo shows open again (a chat continued while a hook was
   * missed): its activity follows the agent's snapshot again. Only the snapshot is read here, since a
   * timeline read loads a stored agent; the reply is read by the next reconcile pass.
   */
  async revive(run: RunRecord): Promise<void> {
    const paseo = this.options.paseo();
    if (!paseo || !run.agentId || run.activity !== "stopped") return;
    const seen = this.hookCount.get(run.run_id) ?? 0;
    const refreshed = await paseo.agents.ref(run.agentId).refresh();
    if (!refreshed || (this.hookCount.get(run.run_id) ?? 0) !== seen || run.activity !== "stopped") return;
    this.heard(run.run_id);
    const next = activityOf(refreshed.agent as AgentSnapshot);
    if (next.activity === "stopped") return;
    this.set(run, next.activity, { waitingFor: next.waitingFor, waitingKind: next.waitingKind, ...(next.error ? { error: next.error } : {}) });
  }

  /**
   * The assistant's text of the latest turn, cut short. Entries carry a `turnId`; a message sent by
   * another agent or a tool does not always appear as a user message, so the turn, not the last user
   * message, bounds the reply. Without turn ids, the text after the latest user message counts.
   */
  async readLastMessage(run: RunRecord): Promise<void> {
    const paseo = this.options.paseo();
    if (!paseo || !run.agentId) return;
    const seen = this.hookCount.get(run.run_id) ?? 0;
    const page = (await paseo.agents.ref(run.agentId).timeline.refetch({ direction: "tail", limit: 20 })) as {
      entries?: { item?: { type?: string; text?: string }; turnId?: string }[];
    };
    const entries = (page.entries ?? []).filter((e) => e.item);
    let lastUser = -1;
    entries.forEach((entry, index) => {
      if (entry.item!.type === "user_message") lastUser = index;
    });
    const replies = entries.filter((e) => e.item!.type === "assistant_message" && typeof e.item!.text === "string");
    const turn = replies.at(-1)?.turnId;
    const text = (turn ? replies.filter((e) => e.turnId === turn) : replies.filter((e) => entries.indexOf(e) > lastUser))
      .map((e) => e.item!.text!.trim())
      .filter(Boolean)
      .join("\n")
      .trim();
    // A new turn started while this was read: its reply is not this one.
    if (!text || (this.hookCount.get(run.run_id) ?? 0) !== seen) return;
    run.lastMessage = text.length <= LAST_MESSAGE_CHARS ? text : `${text.slice(0, LAST_MESSAGE_CHARS - 1)}…`;
    this.options.runs()?.save();
    this.options.onLastMessage?.(run);
  }

  /**
   * Activity from each tracked agent's own snapshot: catches every hook missed while the plugin was
   * reloading or the daemon restarting. A run whose agent is closed, archived or gone is stopped.
   */
  async reconcile(): Promise<void> {
    const paseo = this.options.paseo();
    const store = this.options.runs();
    if (!paseo || !store || this.reconciling) {
      // Without the data (the ownership was lost) the followed runs are dropped all the same.
      if (!store) this.options.onReconciled?.();
      return;
    }
    this.reconciling = true;
    try {
      for (const run of store.runs.values()) {
        if (run.adopted?.trunk && this.options.isLive?.(run) !== false) this.options.onReconcileTrunk?.(run);
        // Before the skips below: an ended or stopped run's unresolved stop is checked too.
        if (run.agentId && stopUnresolved(run)) {
          try {
            await this.options.onUnresolvedStop?.(run);
          } catch (error) {
            this.log(`run ${run.run_id}: checking its stop failed: ${String(error)}`);
          }
        }
        if (!run.agentId || run.activity === "stopped" || run.activity === "launching") continue;
        // A released, finished or taken-over task's run is no longer this machine's to follow.
        if (this.options.isLive?.(run) === false) {
          // One at a time, inside the pass: never a burst of stops; one that throws ends nothing else.
          try {
            await this.options.onRunOver?.(run);
          } catch (error) {
            this.log(`run ${run.run_id}: stopping its agent failed: ${String(error)}`);
          }
          continue;
        }
        const seen = this.hookCount.get(run.run_id) ?? 0;
        try {
          // try/catch, not .catch(): the pass must not take another tick to apply a snapshot.
          let refreshed;
          try {
            refreshed = await paseo.agents.ref(run.agentId).refresh();
          } catch (error) {
            this.unheard(run.run_id, (error as Error).message);
            throw error;
          }
          if ((this.hookCount.get(run.run_id) ?? 0) !== seen) continue;
          this.heard(run.run_id, { tokens: tokensOf((refreshed?.agent as { lastUsage?: unknown } | undefined)?.lastUsage) });
          if (!refreshed) {
            this.set(run, "stopped");
            continue;
          }
          const next = activityOf(refreshed.agent as AgentSnapshot);
          // A failed turn leaves the agent idle; the failure stays shown until the next turn starts.
          if (run.activity === "failed" && next.activity === "waiting") continue;
          if (next.activity !== run.activity || next.waitingFor !== run.waitingFor || (next.waitingKind ?? "permission") !== (run.waitingKind ?? "permission")) {
            this.set(run, next.activity, { waitingFor: next.waitingFor, waitingKind: next.waitingKind, ...(next.error ? { error: next.error } : {}) });
          }
          // A reply a missed hook did not read, or one read wrongly, is read again while the agent waits.
          if (next.activity === "waiting") await this.readLastMessage(run);
          this.noteSettings(run, refreshed.agent as AgentSettingsSnapshot);
          const cwd = (refreshed.agent as { cwd?: string }).cwd;
          if (cwd && next.activity !== "stopped") this.options.onAgentSeen?.(run, cwd);
        } catch (error) {
          this.log(`reconcile ${run.run_id}: ${(error as Error).message}`);
        }
      }
      for (const runId of [...this.signals.keys(), ...this.events.keys()]) {
        if (store.runs.has(runId)) continue;
        this.signals.delete(runId);
        this.events.delete(runId);
      }
      this.options.onReconciled?.();
    } finally {
      this.reconciling = false;
    }
  }

  /** Keeps the mode and effort Paseo reports for the run's agent, so a screen can say what it actually runs with. */
  private noteSettings(run: RunRecord, agent: AgentSettingsSnapshot): void {
    // The provider and model are kept for a consult pilot's run only (server/runner/pilot.ts): other runs are recorded as before.
    const reported = reportedSettings(agent, Boolean(run.pilot));
    const before = run.reported;
    if (!reported || (reported.modeId === before?.modeId && reported.effortId === before?.effortId && reported.providerId === before?.providerId && reported.modelId === before?.modelId)) return;
    run.reported = reported;
    this.options.runs()?.save();
  }

  start(): void {
    if (this.timer) return;
    void this.reconcile().catch(() => undefined);
    this.tickAt = this.time();
    this.timer = setInterval(() => {
      // A tick during a pass that still runs reads nothing.
      if (!this.reconciling) this.tickAt = this.time();
      void this.reconcile().catch(() => undefined);
    }, this.options.reconcileEveryMs ?? RECONCILE_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.tickAt = 0;
  }
}
