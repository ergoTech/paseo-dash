import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { HealthState, RunHealth, taskHealthRpc } from "../shared/health.ts";
import { hasLiveRun, type Task } from "../shared/model.ts";
import { redactSecrets } from "./agent-tools/redact.ts";
import { cut, localHost, localRun } from "./api/view.ts";
import type { WriteContext } from "./api/writes.ts";
import type { Dashboard } from "./dashboard.ts";
import { queueReason } from "./managed/rpc.ts";
import type { RunRecord } from "./runner/runs.ts";
import { stopProblem } from "./runner/stop.ts";
import { locate } from "./views.ts";

/**
 * A run's health from what this Mac already holds in memory, runs.json and recovery.json. Observation
 * only: it calls neither Paseo nor the forge, writes nothing, and nothing decides to stop or start by it.
 */

/** Longer than three reconcile passes without an answer from Paseo: what the agent does is not known. */
export const STALE_MS = 10 * 60_000;
/** An agent at work with no call and no event for this long is called quiet, not stuck. */
export const QUIET_MS = 15 * 60_000;
/** Room for a stop problem or a queue's hold with its card's reason. */
const NOTE_CHARS = 500;

/** Diagnostic text as it is shown: secrets out, then one line. Redacted before this cut. */
export const safe = (text: string) => cut(redactSecrets(text).text.replace(/\s+/g, " ").trim(), NOTE_CHARS);

const ms = (iso: string | undefined) => (iso ? Date.parse(iso) : Number.NaN);
const iso = (at: number | undefined) => (at === undefined || !Number.isFinite(at) ? "" : new Date(at).toISOString());
export const minutes = (span: number) => (span < 3_600_000 ? `${Math.max(0, Math.floor(span / 60_000))} min` : `${Math.floor(span / 3_600_000)} h ${Math.floor((span % 3_600_000) / 60_000)} min`);

interface Verdict {
  state: HealthState;
  note: string;
}

function classify(dashboard: Dashboard, run: RunRecord, now: number): Verdict {
  const seen = dashboard.tracker.signals.get(run.run_id);
  if (run.activity === "launching") return { state: "launching", note: run.error ? safe(run.error) : "its start is not finished" };
  if (run.activity === "failed") return { state: "failed", note: safe(run.error ?? "the agent failed") };
  if (run.activity === "stopped") return { state: "gone", note: "its agent is closed, archived or gone" };
  // A pending prompt is known until something answers it, however old the last read is.
  if (run.activity === "needs_input") return { state: run.waitingKind === "question" ? "question" : "permission", note: safe(run.waitingFor ?? "waits for your answer") };
  if (!run.agentId) return { state: "unverified", note: "no agent is recorded for this run" };
  if (!seen?.okAt) return seen?.error ? { state: "stale", note: "its agent could not be read since the plugin started" } : { state: "unverified", note: "its agent is not read yet since the plugin started" };
  if (seen.error || now - seen.okAt > STALE_MS) return { state: "stale", note: `no answer about its agent for ${minutes(now - seen.okAt)}; what it does now is not known` };

  const working = run.activity === "working";
  // Sub-agent facts are read when a turn ends and while the agent waits: an old reading, or one from
  // before the turn now running, is no evidence.
  const facts = dashboard.waits.facts.get(run.run_id);
  const fresh = facts && now - facts.at <= STALE_MS && (!working || facts.at >= ms(run.activityAt)) ? facts : undefined;
  if (fresh?.asking) return { state: fresh.asking.kind === "question" ? "question" : "permission", note: safe(`a sub-agent asks: ${fresh.asking.text}`) };
  const timeline = dashboard.follower.signalOf(run.run_id);
  // A long build: its call is open, so silence is expected.
  if (working && timeline?.running) return { state: "running_call", note: `a ${timeline.running.op} call is running for ${minutes(now - timeline.running.since)}` };
  const children = (fresh?.working ?? 0) + dashboard.follower.runningSubAgents(run.run_id);
  if (children) return { state: "child", note: `${children === 1 ? "a sub-agent" : `${children} sub-agents`} of it at work` };
  const silent = now - lastActivity(dashboard, run).at;
  const pending = fresh?.checks === "pending" || fresh?.checks === "waiting";
  if (pending && (!working || silent > QUIET_MS)) return { state: "check", note: `its PR/MR's checks are ${fresh!.checks}` };
  if (!working) return { state: "waiting", note: run.waitingOn ? safe(`it said it waits for ${run.waitingOn.kind}${run.waitingOn.note ? `: ${run.waitingOn.note}` : ""}`) : "its turn ended; it waits for a message" };
  if (!timeline) return { state: "working", note: "at work; its calls are not followed here" };
  if (silent > QUIET_MS) return { state: "quiet", note: `alive by Paseo's word, no call or event for ${minutes(silent)}` };
  return { state: "working", note: "at work" };
}

/** The latest sign of the agent itself: a call on its timeline, a hook or its state changing. */
function lastActivity(dashboard: Dashboard, run: RunRecord): { at: number; from: string } {
  const signs: { at: number; from: string }[] = [
    { at: ms(run.activityAt), from: `its state became ${run.activity}` },
    { at: dashboard.follower.signalOf(run.run_id)?.lastAt ?? Number.NaN, from: "a tool call" },
    { at: dashboard.tracker.signals.get(run.run_id)?.hookAt ?? Number.NaN, from: "a Paseo event" },
  ].filter((sign) => Number.isFinite(sign.at));
  return signs.sort((a, b) => b.at - a.at)[0] ?? { at: Number.NaN, from: "" };
}

function recoveryOf(run: RunRecord): string[] {
  const attempt = run.attempts.at(-1);
  const stop = stopProblem(run);
  return [
    run.claim === "undecided" ? "The claim's push had no clear answer: nothing is created until it is won." : "",
    attempt?.unclear ? `It is not known whether its agent was made: it is looked for, never asked for again (${attempt.unclear})` : "",
    run.activity === "launching" && attempt?.error ? `Attempt ${attempt.n}: ${attempt.error}` : "",
    stop,
  ]
    .filter(Boolean)
    .map(safe);
}

export function healthOf(dashboard: Dashboard, task: Task, host: string, now: number): RunHealth | null {
  if (!hasLiveRun(task)) return null;
  const run = localRun(dashboard.runs, task);
  const empty = { agentId: "", attempt: "", lastUpdate: "", lastUpdateFrom: "", checkedAt: "", monitorError: "", nextCheck: "", recovery: [], retryNote: "", retry: false, tokens: null, events: [] };
  const id = { host: task.run_host ?? "", run: task.run_id ?? "" };
  if (!run) {
    const here = task.run_host === host;
    return { ...empty, ...id, state: here ? "unverified" : "elsewhere", note: here ? "started on this Mac, but it has no record of the run" : `only ${task.run_host ?? "the machine that runs it"} knows what its agent does` };
  }
  const seen = dashboard.tracker.signals.get(run.run_id);
  const attempt = run.attempts.at(-1);
  const last = lastActivity(dashboard, run);
  return {
    ...id,
    ...classify(dashboard, run, now),
    agentId: run.agentId ?? "",
    attempt: attempt ? `${attempt.n} (${attempt.state})` : run.adopted ? "tracked, no start attempt" : "",
    lastUpdate: iso(last.at),
    lastUpdateFrom: last.from,
    checkedAt: iso(seen?.okAt),
    monitorError: seen?.error ? safe(seen.error) : "",
    nextCheck: iso(dashboard.tracker.nextCheckAt(run, now)),
    recovery: recoveryOf(run),
    retryNote: safe(dashboard.recovery?.line(run.run_id) ?? ""),
    retry: dashboard.recovery?.cancellable(run.run_id) ?? false,
    tokens: seen?.tokens ?? null,
    events: dashboard.tracker.eventsOf(run.run_id).map((event) => ({ at: iso(event.at), text: safe(event.text) })),
  };
}

export function readHealth(ctx: WriteContext, input: RpcInput<typeof taskHealthRpc>, now = Date.now(), host = localHost()): RpcOutput<typeof taskHealthRpc> {
  const { dashboard } = ctx;
  if (!dashboard.owner && dashboard.ownerReason) return { run: null, queue: "", error: dashboard.ownerReason };
  const found = locate(dashboard, input.task);
  if (!found || found.loaded.entity.type !== "task") return { run: null, queue: "", error: `No task ${input.task}.` };
  const task = found.loaded.entity;
  const run = healthOf(dashboard, task, host, now);
  return { run, queue: run ? "" : safe(queueReason(ctx, found.entry, task)), error: "" };
}
