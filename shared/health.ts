import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * What can be said about a task's run without acting on it (server/health.ts): the last reliable
 * signal, where it runs, which attempt it is, why it waits and what is checked next. A read only:
 * only the screens use it, and it is not described to God Mode.
 */

export const HEALTH_STATES = [
  /** The run is another machine's: only that one knows. */
  "elsewhere",
  /** This Mac has no record or no signal to judge by. */
  "unverified",
  /** The latest reads of the agent failed or are too old: what it does now is not known. */
  "stale",
  "launching",
  "failed",
  /** The agent is closed, archived or gone. */
  "gone",
  "permission",
  "question",
  /** A sub-agent of it is at work. */
  "child",
  /** Its PR/MR's checks run. */
  "check",
  /** A tool call is still running: a long build says nothing until it ends. */
  "running_call",
  /** At work by Paseo's word, with no call or event for a long time. */
  "quiet",
  "working",
  /** Its turn ended; it waits for a message. */
  "waiting",
] as const;
export type HealthState = (typeof HEALTH_STATES)[number];

const tokens = z.object({
  input: z.number().optional(),
  cached: z.number().optional(),
  output: z.number().optional(),
  contextUsed: z.number().optional(),
  contextMax: z.number().optional(),
  costUsd: z.number().optional(),
});
export type TokenCounts = z.output<typeof tokens>;

export const runHealth = z.object({
  state: z.enum(HEALTH_STATES),
  /** One redacted line: the fact behind the state. */
  note: z.string(),
  host: z.string(),
  run: z.string(),
  agentId: z.string(),
  /** "2 (agent)"; "" when this Mac has no record. */
  attempt: z.string(),
  /** The agent's last sign of activity (ISO), and what it was; "" without one. */
  lastUpdate: z.string(),
  lastUpdateFrom: z.string(),
  /** When Paseo last answered about this agent (ISO); "" when not since the plugin started. */
  checkedAt: z.string(),
  /** Why the last reads failed, redacted; "" when they did not. */
  monitorError: z.string(),
  /** When this Mac next reads the agent (ISO); "" when no read is planned. */
  nextCheck: z.string(),
  /** What is pending to be settled, redacted. */
  recovery: z.array(z.string()),
  /** What the recovery pilot does about the run (server/recovery/); "" while it has nothing to say. */
  retryNote: z.string(),
  /** Its retries can still be canceled. */
  retry: z.boolean(),
  /** Only the counters Paseo reported; null when it reported none. */
  tokens: tokens.nullable(),
  /** The latest changes this Mac saw since the plugin started, oldest first. */
  events: z.array(z.object({ at: z.string(), text: z.string() })),
});
export type RunHealth = z.output<typeof runHealth>;

export const taskHealthRpc = defineRpc({
  name: "task.health",
  input: z.object({ task: z.string().min(1).describe("Task id") }),
  output: z.object({
    /** The live run; null without one. */
    run: runHealth.nullable(),
    /** Why the managed queue does not start a card without a run; "" when its queue is off. */
    queue: z.string(),
    error: z.string(),
  }),
});
