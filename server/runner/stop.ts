import { homedir } from "node:os";
import { join } from "node:path";
import { type CommandRunner, systemCommand } from "../tracker/forge.ts";
import type { RunRecord, RunStore } from "./runs.ts";

/**
 * Stopping an agent's turn (D23: a release, cancel or done stops the run's agent; its chat stays).
 * The plugin SDK of Paseo 0.13 has no call for it (an agent handle can archive, detach or send, not
 * interrupt), so this runs the Paseo CLI's `paseo agent stop <id>`: it interrupts a running agent
 * and does nothing to an idle one. The CLI is looked for on PATH, then where the Paseo app installs it.
 *
 * A run gets one stop command at most. Its attempt is kept apart from a confirmed stop (`stop` and
 * `stoppedAt` in runs.json): a failed or unanswered one stays unresolved, and is said, until the agent
 * is seen not at work.
 */

export interface StopResult {
  ok: boolean;
  /** Why it could not be stopped, as a person reads it; empty when it was. */
  error: string;
  /** No answer came: the agent may or may not have stopped. */
  unknown?: boolean;
}

export type AgentStopper = (agentId: string) => Promise<StopResult>;

const TIMEOUT_MS = 10_000;

export function cliCandidates(home = homedir()): string[] {
  return [process.env.PASEO_CLI ?? "", "paseo", join(home, ".local", "bin", "paseo"), "/Applications/Paseo.app/Contents/Resources/bin/paseo"].filter(Boolean);
}

export function cliStopper(run: CommandRunner = systemCommand, candidates = cliCandidates()): AgentStopper {
  return async (agentId) => {
    const args = ["agent", "stop", agentId, "--json", ...(process.env.PASEO_HOME ? ["--home", process.env.PASEO_HOME] : [])];
    let missing = "";
    for (const command of candidates) {
      const answer = await run(command, args, homedir(), TIMEOUT_MS);
      if (answer.code === 0) return { ok: true, error: "" };
      // Ended by the time limit: the command may have reached the daemon, so no other place is tried.
      if (answer.killed) return { ok: false, unknown: true, error: `paseo agent stop gave no answer in ${TIMEOUT_MS / 1000} s` };
      const said = (answer.stderr ?? answer.stdout).trim();
      if (/ENOENT|command not found/.test(said)) {
        missing = command;
        continue;
      }
      return { ok: false, error: `paseo agent stop failed: ${said.split("\n")[0] || `exit ${answer.code}`}` };
    }
    return { ok: false, error: `the Paseo CLI was not found${missing ? ` (tried ${candidates.join(", ")})` : ""}; stop the agent in its chat` };
  };
}

/** A stop command was sent, or tried, and nothing has confirmed it since. */
export function stopUnresolved(run: RunRecord): boolean {
  const state = run.stop?.state;
  return state === "sent" || state === "failed" || state === "unknown";
}

/** Why an unresolved stop is so; "" for any other run. */
export function stopWhy(run: RunRecord): string {
  return stopUnresolved(run) ? (run.stop!.why ?? "no answer to the stop command is recorded") : "";
}

/** An unresolved stop as a person reads it; "" when there is none. */
export function stopProblem(run: RunRecord): string {
  if (!stopUnresolved(run)) return "";
  const at = run.stop!.at.slice(0, 16).replace("T", " ");
  return `Stopping its agent is not confirmed (tried ${at} UTC: ${stopWhy(run)}): it may still be at work; check its chat and stop it there`;
}

/** `stopProblem` of a run that still holds its agent: one a newer run holds is that run's to show. */
export function shownStopProblem(runs: RunStore | undefined, run: RunRecord): string {
  return run.agentId && runs?.byAgent(run.agentId) === run ? stopProblem(run) : "";
}

/** The unresolved stops of a task's runs on this machine, in one line. */
export function taskStopWarning(runs: RunStore | undefined, task: string): string {
  return [...(runs?.runs.values() ?? [])]
    .filter((run) => run.task === task)
    .map((run) => shownStopProblem(runs, run))
    .filter(Boolean)
    .join("; ");
}
