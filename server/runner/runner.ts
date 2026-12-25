import type { PaseoApi } from "../paseo.ts";
import type { McpServerConfig, ToolPolicy } from "@getpaseo/protocol/agent-types";
import { STARTED_CARD } from "../../shared/timeline.ts";
import type { Attempt, RunRecord, RunStore } from "./runs.ts";
import type { AgentSettings } from "./profiles.ts";
import type { Pilot } from "./pilot.ts";

/**
 * Turns a won claim into a worktree workspace and an agent (05-architecture.md, Starting a task).
 * Every step is persisted before it is sent, and each attempt sends exactly the requests it stored,
 * under its own idempotency key (I6), so a reload or a lost answer resends the same thing and Paseo
 * returns what it already made. A failed or unclear step is reconciled from Paseo (the run's label,
 * the workspace it made) before anything is declared failed.
 *
 * An asked-for agent ends one of three ways. Adopted: exactly one fits the run. Refused: Paseo itself
 * said nothing was made and none is listed, so the claim is released. Unclear (everything else): the
 * claim stays with the reason, the agent is only looked for from then on, never asked for again, and
 * a person decides by releasing the task. An empty list is never proof that nothing was made.
 */

export const LABEL_RUN = "dashboard.run";

/** Ends the error of a dropped start whose asked-for agent was never taken as the run's (`mayHaveAgent`). */
export const UNFOUND = "none was adopted or stopped";

const severalListed = (matches: Match[]) => `Paseo lists ${matches.length} agents of this run (${matches.map((m) => m.agentId).join(", ")})`;

/** Whether a dropped start's stored error leaves its agent possibly at work; older runs name several without a count. */
export function droppedUnfound(error: string): boolean {
  return error.includes(UNFOUND) || error.includes("Paseo lists agents of this run (");
}

/** The agents of a run that has none of its own, when Paseo last listed several for it; else "". */
export function ambiguousAgents(run: RunRecord): string {
  return /Paseo lists (?:\d+ )?agents of this run \(([^)]*)\)/.exec(run.error ?? "")?.[1] ?? "";
}

const NOT_HELD = "The task is no longer held by this run (released or changed meanwhile); nothing more was started.";
/** How many times one plugin lifetime reads Paseo for an unclear agent; a reload reads again. */
const AGENT_CHECKS = 10;

export interface LaunchInput {
  run_id: string;
  space: string;
  task: string;
  title: string;
  project: string;
  projectId: string;
  branch: string;
  base: string | undefined;
  /** A new worktree (branched off, or a checkout of the existing branch), or the previous run's workspace. */
  workspace?: { kind: "new"; action: "branch-off" | "checkout" } | { kind: "reuse"; workspaceId: string };
  prompt: string;
  settings: AgentSettings;
  /** The consult pilot this run was started under; kept so the run can say what Paseo reports against it. */
  pilot?: Pilot;
  /** A hash of the instructions in the prompt (server/recovery/instructions.ts). */
  instructions?: string;
  started: string;
  /** The agent tools bridge for this run, when available, and the token it carries. */
  tools?: { server: McpServerConfig; policy: ToolPolicy; token: string };
}

export interface RunnerOptions {
  store: RunStore;
  paseo: () => PaseoApi | undefined;
  now?: () => Date;
  log?: (message: string) => void;
  /**
   * Whether the run still holds its task. Asked before anything is created, again right before the
   * agent is asked for, and once it exists. Undefined (it cannot be told yet) creates and settles
   * nothing: a later `recover()` goes on. Without this option every run holds.
   */
  holds?: (run: RunRecord) => boolean | undefined;
  /** Stops the agent of a run that lost its task while the agent was being made; answers why it could not. */
  stop?: (run: RunRecord) => Promise<string>;
  /** How often to re-read a new workspace whose branch is not known yet. */
  branchChecks?: number;
  branchCheckDelayMs?: number;
  /** How many reads an unclear agent gets before a person is asked to decide. */
  agentChecks?: number;
  /**
   * Ends the claim of a start under which nothing can run (Paseo was not asked for its agent, or
   * refused it): the task goes back to be started again instead of staying held.
   */
  release?: (run: RunRecord) => void;
  /**
   * The run has its agent. Paseo starts the first turn as it creates the agent, before the run knows
   * the agent's id, so that turn's start hook cannot find the run: what follows the agent starts here.
   */
  onAgent?: (run: RunRecord) => void;
}

export class Runner {
  private readonly options: RunnerOptions;
  private readonly driving = new Map<string, Promise<void>>();
  /** Reads spent on each unclear agent in this plugin lifetime. */
  private readonly checks = new Map<string, number>();

  constructor(options: RunnerOptions) {
    this.options = options;
  }

  private get store(): RunStore {
    return this.options.store;
  }

  private stamp(): string {
    return (this.options.now ?? (() => new Date()))().toISOString();
  }

  private log(message: string): void {
    this.options.log?.(message);
  }

  /**
   * Records the run and its first attempt, then drives it in the background. A run whose claim is
   * still undecided is only recorded; `claimDecided` starts or drops it.
   */
  launch(input: LaunchInput, claim: "won" | "undecided" = "won"): RunRecord {
    const attempt: Attempt = {
      n: 1,
      key: `dashboard:${input.run_id}:1`,
      workspaceRequest:
        input.workspace?.kind === "reuse"
          ? { reuse: input.workspace.workspaceId }
          : {
              // Named as people read it, like the agent: "<task id> · <task title>"; the branch stays ASCII.
              title: input.title,
              source:
                input.workspace?.action === "checkout"
                  ? { kind: "worktree", projectId: input.projectId, action: "checkout", refName: input.branch }
                  : {
                      kind: "worktree",
                      projectId: input.projectId,
                      action: "branch-off",
                      branchName: input.branch,
                      ...(input.base ? { baseBranch: input.base } : {}),
                    },
            },
      ...(input.workspace?.kind === "reuse" ? { workspaceId: input.workspace.workspaceId } : {}),
      agentRequest: {
        title: input.title,
        prompt: input.prompt,
        labels: { dashboard: "1", "dashboard.space": input.space, "dashboard.task": input.task, [LABEL_RUN]: input.run_id },
        config: {
          provider: input.settings.provider,
          ...(input.settings.modeId ? { modeId: input.settings.modeId } : {}),
          ...(input.settings.thinkingOptionId ? { thinkingOptionId: input.settings.thinkingOptionId } : {}),
          ...(input.settings.featureValues ? { featureValues: input.settings.featureValues } : {}),
          ...(input.tools ? { mcpServers: { dashboard: input.tools.server }, toolPolicy: input.tools.policy } : {}),
        },
      },
      state: "pending",
    };
    const run: RunRecord = {
      run_id: input.run_id,
      space: input.space,
      task: input.task,
      project: input.project,
      projectId: input.projectId,
      branch: input.branch,
      started: input.started,
      attempts: [attempt],
      claim,
      ...(input.workspace?.kind === "reuse" ? { workspaceId: input.workspace.workspaceId } : {}),
      ...(input.tools ? { token: input.tools.token } : {}),
      activity: "launching",
      activityAt: this.stamp(),
      ...(input.pilot ? { pilot: input.pilot } : {}),
      ...(input.instructions ? { instructions: input.instructions } : {}),
      asked: {
        ...(input.settings.modeId ? { modeId: input.settings.modeId } : {}),
        mode: input.settings.mode,
        ...(input.settings.thinkingOptionId ? { effortId: input.settings.thinkingOptionId } : {}),
        effort: input.settings.effort,
        ...(input.settings.modelId ? { modelId: input.settings.modelId } : {}),
      },
    };
    this.store.put(run);
    if (claim === "won") this.drive(run);
    return run;
  }

  /** A claim decided by a later fetch (I5): the start goes on when it landed, and is dropped when not. */
  claimDecided(runId: string, won: boolean): void {
    const run = this.store.runs.get(runId);
    if (!run || run.claim !== "undecided") return;
    if (run.adopted) {
      // A tracked workspace has nothing to create: the run is kept when it landed and dropped when not.
      if (!won) return this.store.remove(runId);
      run.claim = "won";
      return this.store.save();
    }
    if (won) {
      run.claim = "won";
      this.store.save();
      this.drive(run);
      return;
    }
    const attempt = run.attempts.at(-1);
    if (attempt) this.fail(run, attempt, "The claim did not land in the plan repo; nothing was started.");
  }

  /** Runs whose last attempt did not finish are driven again with the requests they stored. */
  recover(): void {
    for (const run of this.store.runs.values()) {
      const last = run.attempts.at(-1);
      if (run.claim === "won" && last && last.state !== "done" && last.state !== "failed") this.drive(run);
    }
  }

  private drive(run: RunRecord): void {
    if (this.driving.has(run.run_id)) return;
    this.driving.set(
      run.run_id,
      this.step(run)
        .catch((error: unknown) => this.log(`run ${run.run_id}: ${(error as Error).message}`))
        .finally(() => this.driving.delete(run.run_id)),
    );
  }

  /** Resolves once the starts being driven now stopped: done, failed or left for a later `recover()`. */
  async idle(): Promise<void> {
    await Promise.all(this.driving.values());
  }

  private holds(run: RunRecord): boolean | undefined {
    return this.options.holds ? this.options.holds(run) : true;
  }

  private async step(run: RunRecord): Promise<void> {
    const paseo = this.options.paseo();
    const attempt = run.attempts.at(-1);
    if (!attempt) return;
    if (!paseo) {
      this.log(`run ${run.run_id}: waiting for Paseo to connect`);
      return;
    }
    // A start resumed after a reload may find the task released or taken meanwhile.
    const held = this.holds(run);
    if (held === undefined) return;
    if (!held) return this.lost(paseo, run, attempt);
    // Paseo's own word that a failed creation made nothing; the error it throws does not carry it.
    let refused = false;
    try {
      if (!attempt.agentId) {
        // What came of this agent is not known: it is only looked for, never asked for again.
        if (attempt.unclear) return await this.recheck(paseo, run, attempt);
        // Stored before `agents.create`, so an earlier drive may have sent it: what it made is read first.
        const asked = attempt.state === "agent";
        if (asked) {
          const seen = await this.lookUp(paseo, run);
          if (seen.matches.length || seen.elsewhere.length) return await this.settle(paseo, run, attempt, "its creation was interrupted", false);
        }
        // The branch the creation answer reports. Paseo fills it from the worktree it just made, while
        // a later read of the workspace only has it once the daemon's git watcher has looked.
        let reported: string | undefined;
        if (!attempt.workspaceId) {
          attempt.state = "workspace";
          this.store.save();
          const create = () => paseo.workspaces.create({ ...(attempt.workspaceRequest as object), idempotencyKey: attempt.key } as never);
          // Asked again with the same key and request (I6): a lost answer gets what Paseo made or is
          // still making. A recorded "outcome unknown" fails again, and then the workspace is looked for.
          const workspace: { id: string; current?: () => unknown } = await create()
            .catch(() => create())
            .catch(async (error: unknown) => {
              const found = await this.findWorkspace(paseo, run).catch(() => undefined);
              if (found) return { id: found };
              throw error;
            });
          attempt.workspaceId = workspace.id;
          run.workspaceId = workspace.id;
          this.store.save();
          reported = branchIn(workspace.current?.());
        }
        // `agents.create` reads the workspace before it sends anything: read here, so that a read that
        // fails is not taken for a creation without an answer.
        const workspace = paseo.workspaces.ref(attempt.workspaceId);
        const descriptor = await workspace.refresh();
        if (!descriptor) throw new Error(`Paseo has no workspace ${attempt.workspaceId}`);
        const actual = reported || branchIn(descriptor) || (await this.branchOf(paseo, attempt.workspaceId));
        // The creation and the reads took time: the claim is asked about again, and nothing is awaited
        // between this answer and `agents.create`. A run that lost its task archives and releases nothing.
        const still = this.holds(run);
        if (still === undefined) return;
        if (!still) return await this.lost(paseo, run, attempt);
        if (actual !== run.branch) {
          // An agent asked for before may be in that workspace and have moved it: nothing is archived or released.
          if (asked) return await this.settle(paseo, run, attempt, `the workspace of its interrupted creation is no longer on ${run.branch}`, false);
          return await this.wrongBranch(paseo, run, attempt, actual);
        }
        attempt.state = "agent";
        this.store.save();
        const onEvent = (creation: { phase?: string; outcomeUnknown?: boolean }) => {
          refused = creation.phase === "failed" && creation.outcomeUnknown === false;
        };
        const agent = await workspace.agents.create({ ...(attempt.agentRequest as object), idempotencyKey: `${attempt.key}:agent`, onEvent } as never);
        attempt.agentId = agent.id;
        run.agentId = agent.id;
      }
      await this.started(paseo, run, attempt);
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      // The agent is known: the claim is its run's, and a later `recover()` goes on.
      if (attempt.agentId) return this.log(`run ${run.run_id}: ${message}`);
      // Asked for and not answered with an agent: only `settle` says what that means for the claim.
      if (attempt.state === "agent") return await this.settle(paseo, run, attempt, message, refused);
      const still = this.holds(run);
      // Nothing is settled while it cannot be told: a later `recover()` asks Paseo again.
      if (still === undefined) return this.log(`run ${run.run_id}: ${message}; not settled, the claim cannot be told now`);
      // The task was released or taken meanwhile: there is no claim of this run left to release.
      if (!still) return this.lost(paseo, run, attempt);
      // No agent was asked for, so nothing runs under the claim.
      const orphan = !attempt.workspaceId && attempt.state === "workspace" ? " A workspace Paseo may have made for it stays in Paseo." : "";
      // Said as the step that failed: Paseo refusing the worktree (a branch git holds elsewhere) is not an agent failing.
      const step = attempt.state === "workspace" && !attempt.workspaceId ? `Creating the workspace on ${run.branch} failed` : "Starting the agent failed";
      this.giveUp(run, attempt, step, message, orphan);
    }
  }

  /** Ends a start under which nothing runs, and releases its claim. */
  private giveUp(run: RunRecord, attempt: Attempt, step: string, message: string, orphan = ""): void {
    const released = this.options.release ? `${orphan} Its claim is being released back to todo so the task can be started again.` : "";
    const end = released && !/[.!?]$/.test(message) ? "." : "";
    this.fail(run, attempt, `${step}: ${message}${end}${released}`, true);
  }

  /** One more read for an unclear agent, while this lifetime has reads left; a person is asked after that. */
  private async recheck(paseo: PaseoApi, run: RunRecord, attempt: Attempt): Promise<void> {
    if ((this.checks.get(run.run_id) ?? 0) >= (this.options.agentChecks ?? AGENT_CHECKS)) return;
    await this.settle(paseo, run, attempt, attempt.unclear!, false);
  }

  /**
   * What came of an agent Paseo was asked for, read and never asked again: adopted when exactly one
   * fits the run, released when Paseo refused it and lists none, and otherwise kept unclear.
   * `refused` is Paseo's own answer to the creation that just failed, not an empty list.
   */
  private async settle(paseo: PaseoApi, run: RunRecord, attempt: Attempt, why: string, refused: boolean): Promise<void> {
    this.checks.set(run.run_id, (this.checks.get(run.run_id) ?? 0) + 1);
    let unread = "";
    const seen = await this.lookUp(paseo, run).catch((error: unknown) => {
      unread = String((error as Error)?.message ?? error);
      return undefined;
    });
    const found = seen && only(seen.matches);
    if (found) {
      this.adopt(run, attempt, found);
      return this.started(paseo, run, attempt);
    }
    const still = this.holds(run);
    const nothingListed = !seen || (!seen.matches.length && !seen.elsewhere.length);
    if (still === false) return this.lost(paseo, run, attempt, refused && nothingListed);
    if (refused && nothingListed) {
      // Released only while it can be told the claim is this run's; a later `recover()` asks again, and
      // Paseo, having made nothing, may take the same key anew.
      if (still === undefined) return this.log(`run ${run.run_id}: ${why}; not settled, the claim cannot be told now`);
      return this.giveUp(run, attempt, "Starting the agent failed", why);
    }
    this.keep(run, attempt, why, seen, unread);
  }

  /** The claim stays with the reason: pending while reads are left, failed once a person has to act. */
  private keep(run: RunRecord, attempt: Attempt, why: string, seen: Found | undefined, unread: string): void {
    attempt.unclear ??= why;
    const several = (seen?.matches.length ?? 0) > 1;
    const spent = (this.checks.get(run.run_id) ?? 0) >= (this.options.agentChecks ?? AGENT_CHECKS);
    const found = several
      ? severalListed(seen!.matches)
      : seen?.elsewhere.length
        ? `an agent labelled with this run is outside its workspace (${seen.elsewhere.join(", ")}), so it is not taken as this run's`
        : unread
          ? `Paseo could not list its agents: ${unread}`
          : "Paseo lists no agent of this run yet";
    const claimed = "The task stays claimed and no second agent is asked for";
    // The step comes first: the reads that show this cut it short.
    const next = several
      ? "Leave one of this run's agents unarchived in Paseo and reload the plugin, or release the task to todo."
      : spent
        ? "Reload the plugin to look again, or release the task to todo once Paseo shows no chat of it at work."
        : `${claimed}; this Mac looks again after each sync.`;
    const error = `${next} Paseo gave no clear answer about the agent (${attempt.unclear.replace(/[.\s]+$/, "")}), and ${found}.${several || spent ? ` ${claimed}.` : ""}`;
    // Once failed it stays so until an agent is adopted: a reload's reads do not report it anew.
    const activity = several || spent || run.activity === "failed" ? "failed" : "launching";
    if (run.activity === activity && run.error === error) return this.store.save();
    this.store.setActivity(run, activity, this.stamp(), { error });
    this.log(`run ${run.run_id}: ${error}`);
  }

  private async wrongBranch(paseo: PaseoApi, run: RunRecord, attempt: Attempt, actual: string): Promise<void> {
    // Nothing may run on the wrong branch, or on one Paseo did not name: PR/MR tracking keys on
    // run_branch. Only a workspace this attempt made is archived; the previous run's, being
    // reused, may hold its work.
    const reused = "reuse" in attempt.workspaceRequest;
    const archived = reused
      ? "the previous run's workspace was left as it is"
      : await paseo.workspaces
          .archive(attempt.workspaceId!)
          .then(() => "it was archived")
          .catch(() => "archive it in Paseo");
    const released = this.options.release ? " Its claim is being released back to todo so the task can be started again." : "";
    this.fail(
      run,
      attempt,
      actual
        ? `Paseo made the workspace on branch ${actual} instead of ${run.branch}, so nothing was started and ${archived}. ${run.branch} is probably checked out in another worktree; the extra branch ${actual} stays in the repository.${released}`
        : `Paseo did not report which branch workspace ${attempt.workspaceId} is on, so nothing was started and ${archived}.${released}`,
      true,
    );
  }

  private adopt(run: RunRecord, attempt: Attempt, found: { agentId?: string; workspaceId?: string }): void {
    attempt.workspaceId ??= found.workspaceId;
    attempt.agentId = found.agentId;
    run.workspaceId = found.workspaceId ?? run.workspaceId;
    run.agentId = found.agentId;
    if (attempt.unclear) {
      delete attempt.unclear;
      this.checks.delete(run.run_id);
      this.store.setActivity(run, "launching", this.stamp(), { error: undefined });
    }
  }

  /** The run has its agent: it goes on as long as it still holds its task. */
  private async started(paseo: PaseoApi, run: RunRecord, attempt: Attempt): Promise<void> {
    const held = this.holds(run);
    // The handle is kept either way; while the claim cannot be told, a later `recover()` settles the run.
    if (held === undefined) return this.store.save();
    if (!held) return this.stopLost(run, attempt);
    attempt.state = "done";
    if (run.activity === "launching") this.store.setActivity(run, "working", this.stamp());
    else this.store.save();
    this.options.onAgent?.(run);
    await this.card(paseo, run).catch((error: unknown) => this.log(`run ${run.run_id}: timeline card: ${(error as Error).message}`));
  }

  /**
   * The run lost its task. An agent its start already made is recorded and stopped; nothing is
   * created, archived or released, so a newer owner and a workspace it reuses are left alone.
   * `refused`: Paseo just said the creation made nothing, and it lists nothing.
   */
  private async lost(paseo: PaseoApi, run: RunRecord, attempt: Attempt, refused = false): Promise<void> {
    if (!attempt.agentId && attempt.state === "agent") {
      // The agent was asked for before a restart or a failed answer: it is looked for by the run's label.
      const seen = await this.lookUp(paseo, run).catch((error: unknown) => {
        this.log(`run ${run.run_id}: looking for its agent: ${(error as Error).message}`);
        return undefined;
      });
      // Paseo could not be asked: the run stays unfinished, and a later `recover()` looks again.
      if (!seen) return;
      const found = only(seen.matches);
      if (found) this.adopt(run, attempt, found);
      else if (seen.matches.length) return this.drop(run, attempt, ` ${severalListed(seen.matches)}; ${UNFOUND}: stop them there.`);
      // An empty list is no proof that nothing was made, so the dropped run keeps saying so.
      else if (!refused) return this.drop(run, attempt, ` An agent asked for it may be at work: check Paseo; ${UNFOUND}.`);
    }
    if (!attempt.agentId) return this.drop(run, attempt);
    await this.stopLost(run, attempt);
  }

  /**
   * Ends a start that made no agent and lost its task. Nothing failed, so it reads as stopped (the
   * autopilot pauses a project on a failed run), and there is no claim of this run left to release.
   */
  private drop(run: RunRecord, attempt: Attempt, more = ""): void {
    attempt.state = "failed";
    attempt.error = `${NOT_HELD}${more}`;
    delete attempt.unclear;
    this.store.setActivity(run, "stopped", this.stamp(), { error: attempt.error });
    this.log(`run ${run.run_id}: ${attempt.error}`);
  }

  private async stopLost(run: RunRecord, attempt: Attempt): Promise<void> {
    this.log(`run ${run.run_id}: it lost its task while its agent was being made; stopping agent ${attempt.agentId}`);
    const failed = (await this.options.stop?.(run)) ?? "";
    attempt.state = "done";
    // Not "stopped" after a stop nothing confirmed: the agent may still be at work.
    this.store.setActivity(run, failed ? "working" : "stopped", this.stamp(), failed ? { error: `The task is no longer held by this run, and its agent could not be stopped: ${failed}` } : {});
  }

  /** The workspace's checked-out branch; an empty answer means "not known yet" and is asked again. */
  private async branchOf(paseo: PaseoApi, workspaceId: string): Promise<string> {
    const tries = this.options.branchChecks ?? 5;
    for (let i = 0; i < tries; i += 1) {
      const branch = branchIn(await paseo.workspaces.ref(workspaceId).refresh());
      if (branch) return branch;
      await new Promise((resolve) => setTimeout(resolve, this.options.branchCheckDelayMs ?? 1_000));
    }
    return "";
  }

  /** The workspace an unclear creation made, if exactly one fits (see `pickWorkspace`). */
  private async findWorkspace(paseo: PaseoApi, run: RunRecord): Promise<string | undefined> {
    const listed = await paseo.workspaces.list({});
    const taken = new Set([...this.store.runs.values()].filter((r) => r.run_id !== run.run_id && r.workspaceId).map((r) => r.workspaceId!));
    return pickWorkspace(listed.entries as WorkspaceEntry[], run, taken);
  }

  /** The agents labelled with the run: those in a workspace of the run fit it, the others do not. */
  private async lookUp(paseo: PaseoApi, run: RunRecord): Promise<Found> {
    const listed = await paseo.agents.list({ filter: { labels: { [LABEL_RUN]: run.run_id }, includeArchived: true } } as never);
    const seen: Found = { matches: [], elsewhere: [] };
    for (const entry of listed.entries as { agent?: { id: string; workspaceId?: string | null; archivedAt?: string | null } }[]) {
      const agent = entry.agent;
      if (!agent) continue;
      if (run.attempts.some((a) => a.workspaceId && a.workspaceId === agent.workspaceId)) {
        seen.matches.push({ agentId: agent.id, workspaceId: agent.workspaceId ?? undefined, archived: Boolean(agent.archivedAt) });
      } else seen.elsewhere.push(agent.id);
    }
    return seen;
  }

  /** `release`: nothing can run under this start, so its claim ends with it. */
  private fail(run: RunRecord, attempt: Attempt, error: string, release = false): void {
    attempt.state = "failed";
    attempt.error = error;
    if (release && this.options.release) run.released = true;
    this.store.setActivity(run, "failed", this.stamp(), { error });
    this.log(`run ${run.run_id}: ${error}`);
    if (release) this.options.release?.(run);
  }

  private async card(paseo: PaseoApi, run: RunRecord): Promise<void> {
    if (!run.agentId) return;
    await paseo.agents.ref(run.agentId).timeline.append({
      type: "plugin",
      id: `dashboard-start-${run.run_id}`,
      kind: STARTED_CARD.kind,
      version: STARTED_CARD.version,
      data: { task: run.task, space: run.space, branch: run.branch, run: run.run_id },
    });
  }
}

interface Match {
  agentId: string;
  workspaceId?: string;
  archived: boolean;
}

interface Found {
  matches: Match[];
  /** Ids of agents with the run's label outside its workspaces. */
  elsewhere: string[];
}

/** The one agent that is the run's: the only match, or the only one a person left unarchived. */
function only(matches: Match[]): Match | undefined {
  if (matches.length === 1) return matches[0];
  const open = matches.filter((match) => !match.archived);
  return open.length === 1 ? open[0] : undefined;
}

/** The checked-out branch a workspace descriptor reports; empty when it does not say yet. */
function branchIn(descriptor: unknown): string {
  return (descriptor as { gitRuntime?: { currentBranch?: string | null } | null } | null | undefined)?.gitRuntime?.currentBranch ?? "";
}

export interface WorkspaceEntry {
  id: string;
  projectId?: string | null;
  title?: string | null;
  name?: string | null;
  createdAt?: string | null;
  archivingAt?: string | null;
  gitRuntime?: { currentBranch?: string | null } | null;
}

/**
 * The workspace an unclear creation made: in the run's project, titled and checked out as the run
 * asked, created after the run started (so a person's older workspace on that branch is never
 * taken), and not another run's. Two such workspaces are ambiguous and nothing is adopted.
 */
export function pickWorkspace(entries: WorkspaceEntry[], run: RunRecord, takenByOtherRuns: Set<string>): string | undefined {
  // The title stored in the run's request, as Paseo keeps it (trimmed); `<project>:<branch>` when none is stored.
  const asked = run.attempts?.at(-1)?.workspaceRequest.title;
  const title = typeof asked === "string" && asked.trim() ? asked.trim() : `${run.project}:${run.branch}`;
  const matches = entries.filter(
    (w) =>
      w.projectId === run.projectId &&
      (w.title ?? w.name) === title &&
      w.gitRuntime?.currentBranch === run.branch &&
      !w.archivingAt &&
      Date.parse(w.createdAt ?? "") >= Date.parse(run.started) &&
      !takenByOtherRuns.has(w.id),
  );
  return matches.length === 1 ? matches[0]!.id : undefined;
}
