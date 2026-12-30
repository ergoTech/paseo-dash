import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { type Decision, primaryAction } from "../shared/decisions.ts";
import { PLUGIN_NAME } from "../shared/edition.ts";
import type { NotificationsState } from "../shared/notifications.ts";
import type { NeedsKind } from "../shared/overview.ts";
import { readJsonFile, writeJsonFile } from "./json-file.ts";

/**
 * One system notification per decision of the Decisions view (shared/decisions.ts), for this machine's
 * opt-in (`plugin-data/dashboard/notifications.json`). Nothing else notifies: progress, events and
 * other actors' work stay quiet.
 *
 * - A decision is told by its signature: what it is, its run, since when and why. A changed one is new.
 * - Turning the switch on records what already waits without telling it.
 * - A decision is sent once two passes in a row saw it, so a reading still settling is not one.
 * - After a start the forge readings are empty for a while and a card can read as something else: in
 *   that warm-up only what runs.json alone decides (a permission, a question, a failed agent) is sent,
 *   the rest is recorded silently.
 * - The text is fixed words and the task's id: no title, reason, agent message or queue text.
 * - It never marks an event read.
 */

export const NOTIFY_POLL_MS = 30_000;
/** Sent one by one in a pass; the rest of a backlog is one summary. */
export const NOTIFY_EACH = 3;
/** Longer than the forge trackers' own timers, so each has read once. */
export const WARMUP_MS = 6 * 60_000;
/** A send the host never answers must not stop the passes after it. */
const SEND_MS = 10_000;
/** The needs that come from runs.json alone (server/needs.ts), whatever the forges say. */
const FROM_RUNS = new Set<NeedsKind>(["permission", "question", "failed"]);
/** Signatures kept; the oldest go first. */
const KEEP_SENT = 2000;

/** The part of the host's `server.notifications` used here (Paseo 0.18+; the SDK pinned for typechecking has none). */
export interface HostNotifications {
  send(input: {
    title: string;
    body: string;
    key?: string;
    open?: { type: "agent"; agentId: string } | { type: "screen"; screenId: string; params?: Record<string, string> };
  }): Promise<{ status: string }>;
}

export function hostNotifications(server: unknown): HostNotifications | undefined {
  const found = (server as { notifications?: Partial<HostNotifications> } | undefined)?.notifications;
  return typeof found?.send === "function" ? (found as HostNotifications) : undefined;
}

type Open = NonNullable<Parameters<HostNotifications["send"]>[0]["open"]>;

const SAID: Record<NeedsKind, string> = {
  permission: "an agent asks for a permission",
  question: "an agent asks you a question",
  failed: "an agent failed",
  sync: "plan changes are not pushed",
  answer: "an agent waits for your answer",
  subagent: "a sub-agent is still open",
  gone: "an agent is gone",
  stopped: "an agent stopped",
  checkout: "a tracked checkout waits for you",
  closed: "a PR/MR was closed without a merge",
  partial: "work is partly merged",
  merged: "merged work waits for you",
  accept: "work waits for your review",
  qa: "a QA card waits for you",
  merge: "PRs/MRs wait to be merged",
  reconcile: "cards need reconciling",
  ci: "a manual check waits for you",
};

/** Ages, reading times and the unread-forge mark change by themselves (server/gone.ts, server/qa-cards.ts, server/overview.ts). */
const steady = (why: string) =>
  why
    .replace(/, \d+[mhd] ago/g, "")
    .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d[\d:.]*Z?/g, "")
    .replace(/ · forge not read: may be out of date/g, "")
    .replace(/\s+/g, " ")
    .trim();

function reason(need: Decision["need"]): string {
  // An answer is told apart by its turn (`since`), its message is read later; a sync's count and a
  // sub-agent's state move while nothing new is asked (its question is a need of its own).
  if (!need || need.kind === "answer" || need.kind === "sync" || need.kind === "subagent") return "";
  // A gone agent's text is cut with an age inside it: its evidence says what changed.
  return need.gone ? need.gone.evidence : steady(need.why);
}

export function signature(d: Pick<Decision, "key" | "run" | "need">): string {
  return createHash("sha256").update(JSON.stringify([d.key, d.run, d.need?.since ?? "", reason(d.need)])).digest("hex").slice(0, 24);
}

export function message(d: Decision): Parameters<HostNotifications["send"]>[0] {
  // `space` is set only for a task the plan has: a queue file's other `task` text is not repeated.
  const about = d.space ? d.task || d.space : "";
  const said = d.need ? SAID[d.need.kind] : "an item of your queue file is ready";
  const action = primaryAction(d, true);
  const agent = action.kind === "chat" ? action.agent : action.kind === "reply" ? (d.need?.chat_id ?? "") : "";
  const list: Open = { type: "screen", screenId: "space", params: { tab: "decisions", ...(d.space ? { space: d.space } : {}) } };
  const open: Open = agent ? { type: "agent", agentId: agent } : d.task && d.space && action.kind !== "settings" ? { type: "screen", screenId: "task", params: { task: d.task } } : list;
  return { title: `${PLUGIN_NAME}: waiting for you`, body: about ? `${about}: ${said}` : said, key: signature(d), open };
}

const fileSchema = z.object({ version: z.literal(1), enabled: z.boolean(), baselined: z.boolean(), sent: z.array(z.string()) });
type Stored = z.output<typeof fileSchema>;
const off = (): Stored => ({ version: 1, enabled: false, baselined: false, sent: [] });

export interface NotifierOptions {
  dataDir: string;
  host: HostNotifications | undefined;
  /** Whether this process runs the dashboard; another one leaves the notifying to it. */
  owner: () => boolean;
  /** The Decisions view's read over every space. */
  read: () => Promise<{ error: string; decisions: Decision[] }>;
  log?: (line: string) => void;
  /** Test seams. */
  now?: () => number;
  warmupMs?: number;
}

export class Notifier {
  private readonly options: NotifierOptions;
  private readonly path: string;
  private stored: Stored | undefined;
  private previous = new Set<string>();
  private last = "";
  private logged = "";
  private busy = false;
  /** When this process first ran the dashboard. */
  private since: number | undefined;
  /** Moved by every change of the switch: a pass that started before it writes and sends nothing. */
  private generation = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: NotifierOptions) {
    this.options = options;
    this.path = join(options.dataDir, "notifications.json");
  }

  start(): void {
    if (this.timer || !this.options.host) return;
    this.timer = setInterval(() => void this.tick(), NOTIFY_POLL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.generation++;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private load(): Stored {
    if (!this.stored) {
      const read = readJsonFile(this.path, fileSchema, off);
      if (read.movedAside) this.log(`notifications are off: an unreadable file was moved to ${read.movedAside}`);
      this.stored = read.value;
    }
    return this.stored;
  }

  private save(next: Stored): void {
    writeJsonFile(this.path, next);
    this.stored = next;
  }

  private log(line: string): void {
    if (line !== this.logged) this.options.log?.(line);
    this.logged = line;
  }

  state(): NotificationsState {
    const supported = Boolean(this.options.host);
    if (!this.options.owner()) return { enabled: false, supported, last: "", error: "Paseo Dash does not run in this process" };
    return { enabled: this.load().enabled, supported, last: this.last, error: "" };
  }

  async set(enabled: boolean): Promise<NotificationsState> {
    if (!this.options.owner()) return this.state();
    if (enabled && !this.options.host) return { ...this.state(), error: "this Paseo cannot send plugin notifications; it needs 0.18 or newer" };
    if (enabled !== this.load().enabled) {
      this.generation++;
      this.previous = new Set();
      this.last = "";
      this.save({ ...off(), enabled });
      // What waits now is recorded at once, so the next pass tells only what came after.
      if (enabled) await this.tick();
    }
    return this.state();
  }

  async tick(): Promise<void> {
    if (this.busy || !this.options.host || !this.options.owner()) return;
    this.since ??= (this.options.now ?? Date.now)();
    this.busy = true;
    try {
      if (!this.load().enabled) return;
      await this.pass(this.options.host, this.generation);
    } catch (error) {
      this.log(`notifications: ${String((error as Error)?.message ?? error)}`);
    } finally {
      this.busy = false;
    }
  }

  private async pass(host: HostNotifications, generation: number): Promise<void> {
    const answer = await this.options.read();
    if (answer.error || generation !== this.generation) return;
    const now = new Map(answer.decisions.map((d) => [signature(d), d]));
    const seen = this.previous;
    this.previous = new Set(now.keys());
    if (!this.load().baselined) {
      this.mark([...now.keys()], true);
      return;
    }
    const sent = new Set(this.load().sent);
    let due = [...now].filter(([id]) => seen.has(id) && !sent.has(id));
    if ((this.options.now ?? Date.now)() - this.since! < (this.options.warmupMs ?? WARMUP_MS)) {
      const quiet = due.filter(([, d]) => !d.need || !FROM_RUNS.has(d.need.kind)).map(([id]) => id);
      if (quiet.length) this.mark(quiet, true);
      due = due.filter(([id]) => !quiet.includes(id));
    }
    for (const [id, decision] of due.slice(0, NOTIFY_EACH)) {
      if (!(await this.send(host, message(decision), [id], generation))) return;
    }
    const rest = due.slice(NOTIFY_EACH).map(([id]) => id);
    if (rest.length) {
      const key = createHash("sha256").update(rest.join()).digest("hex").slice(0, 24);
      const body = `${rest.length} more ${rest.length === 1 ? "decision waits" : "decisions wait"} for you`;
      await this.send(host, { title: `${PLUGIN_NAME}: waiting for you`, body, key, open: { type: "screen", screenId: "space", params: { tab: "decisions" } } }, rest, generation);
    }
  }

  /** False: nothing more is sent in this pass, and these are tried again. */
  private async send(host: HostNotifications, input: Parameters<HostNotifications["send"]>[0], ids: string[], generation: number): Promise<boolean> {
    if (generation !== this.generation) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("the host did not answer a send")), SEND_MS);
      timer.unref?.();
    });
    const { status } = await Promise.race([host.send(input), late]).finally(() => clearTimeout(timer));
    if (generation !== this.generation) return false;
    this.last = status;
    if (status === "rate_limited") return false;
    // Suppressed (the user looks at that chat) is final too: the host does not ask for a retry.
    this.mark(ids, this.load().baselined);
    return true;
  }

  private mark(ids: string[], baselined: boolean): void {
    const stored = this.load();
    const sent = [...new Set([...stored.sent, ...ids])].slice(-KEEP_SENT);
    this.save({ ...stored, baselined, sent });
  }
}
