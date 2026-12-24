import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { needItem, QUEUE_ACTORS } from "./overview.ts";
import { queueItem } from "./owner-queue.ts";

/**
 * The Decisions view (04-ux.md, Grouped navigation): what waits for the owner, from the overview's
 * `needs_you` and the ready items of the owner's queue file, with what QA, CI, a deploy and agents do
 * next kept apart. Screens only: never described to God Mode, and nothing here runs or writes anything.
 *
 * Two things are one decision only when their task, run and reason are all the same. Viewing an owner
 * queue item, marking task events read and sending a reply remove nothing: a decision leaves the list
 * when what it rests on is gone.
 */

export const decision = z.object({
  /** Unique in one answer, stable while what it rests on stays. */
  key: z.string(),
  /** The task, "" for a space's sync trouble or a queue item that names none. */
  task: z.string(),
  /** The run it is about, "" without one. */
  run: z.string(),
  /** The space's key; "" for a queue item whose task is no task of a connected space. */
  space: z.string(),
  /** The overview's item; null for something only the owner's queue says. */
  need: needItem.nullable(),
  /** The owner's queue items that say it: their text and commands are data, shown and copied only. */
  queue: z.array(queueItem),
});
export type Decision = z.output<typeof decision>;

export const decisionsReadRpc = defineRpc({
  name: "decisions.read",
  input: z.object({ space: z.string().optional() }),
  output: z.object({
    /** The overview's in its order, then the queue file's. */
    decisions: z.array(decision),
    /** How many needs of the overview there are beyond the ones listed. */
    more: z.number().int(),
    /** Queue items about another space's task, not listed here. */
    other_spaces: z.number().int(),
    /** What others do next: not the owner's decisions. */
    waiting: z.array(needItem.extend({ by: z.enum(QUEUE_ACTORS), who: z.string() })),
    waiting_counts: z.object({ qa: z.number().int(), ci: z.number().int(), agent: z.number().int() }),
    /** Drafts to triage and tasks in review, which have views of their own. */
    inbox: z.number().int(),
    review: z.number().int(),
    /** Why the queue file is not read now (its last good read is used), and when that was. */
    queue_reason: z.string(),
    queue_read_at: z.string(),
    error: z.string(),
  }),
});

/** A reason compared as words: line breaks and runs of spaces do not make another reason. */
const words = (text: string) => text.replace(/\s+/g, " ").trim();

/** Whether two sayings are one decision: the same task, the same run and the same reason. No reason matches nothing. */
export function sameDecision(a: { task: string; run: string; reason: string }, b: { task: string; run: string; reason: string }): boolean {
  return a.task !== "" && a.task === b.task && a.run === b.run && words(a.reason) !== "" && words(a.reason) === words(b.reason);
}

/** What one decision is about, for a mark kept on this client: a new run, reason or waiting time is a new decision. */
export const decisionSubject = (d: Pick<Decision, "task" | "run" | "space" | "need" | "queue">): string =>
  JSON.stringify([d.space, d.task, d.run, words(d.need?.why ?? d.queue[0]?.why ?? ""), (d.need ? d.need.since : d.queue[0]?.ready_at) ?? ""]);

export type PrimaryAction =
  | { kind: "chat"; label: string; agent: string }
  | { kind: "reply"; label: string }
  | { kind: "task"; label: string; task: string }
  | { kind: "settings"; label: string }
  | { kind: "copy"; label: string; command: string; title: string }
  | { kind: "viewed"; label: string }
  | { kind: "none" };

/**
 * The one button of a decision. `chats`: whether this host can open an agent's chat. A task is opened
 * only when it is one of a connected space (`space` set); a command is only ever copied.
 */
export function primaryAction(d: Pick<Decision, "task" | "space" | "need" | "queue">, chats: boolean): PrimaryAction {
  const open = (label: string): PrimaryAction => (d.task && d.space ? { kind: "task", label, task: d.task } : { kind: "none" });
  const need = d.need;
  if (need) {
    const chat = chats && need.chat_id ? need.chat_id : "";
    const inChat = (label: string): PrimaryAction => (chat ? { kind: "chat", label, agent: chat } : open("Open task"));
    switch (need.kind) {
      case "sync":
        return { kind: "settings", label: "Open sync settings" };
      case "permission":
      case "question":
        return inChat("Answer in chat");
      case "answer":
        return need.chat_id && d.task ? { kind: "reply", label: "Reply" } : inChat("Open chat");
      case "failed":
        return inChat("Open chat");
      case "subagent":
        return inChat("Open sub-agent");
      case "stopped":
        return need.chat?.state === "closed" ? inChat("Continue in chat") : open("Open task");
      case "accept":
      case "merged":
        return open("Review the work");
      default:
        return open("Open task");
    }
  }
  const command = d.queue.find((item) => item.command);
  if (command) return { kind: "copy", label: "Copy command", command: command.command, title: command.title };
  if (d.task && d.space) return { kind: "task", label: "Open task", task: d.task };
  return d.queue.some((item) => !item.seen) ? { kind: "viewed", label: "Mark viewed" } : { kind: "none" };
}
