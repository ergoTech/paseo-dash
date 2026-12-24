import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * The owner's queue: a JSON file other sessions write (`scripts/owner-queue.py` of the hub) and this
 * plugin only reads. The bell in the header shows what is `ready` for the owner. Settings screen and
 * the bell only: never described to God Mode, and no RPC here writes the queue file.
 */

/** The file is read only up to this size; a larger one counts as unreadable. */
export const QUEUE_MAX_BYTES = 256 * 1024;
export const QUEUE_MAX_ITEMS = 200;
/** Longest accepted text per field; a longer one is cut, not refused. */
export const QUEUE_FIELD_MAX = { id: 128, title: 300, why: 2000, task: 64, run: 64, command: 2000, ready_when: 500, ready_at: 64 } as const;
/** How often the daemon reads the file, whether or not the file watcher fires. */
export const QUEUE_POLL_MS = 30_000;

export const queueItem = z.object({
  id: z.string(),
  title: z.string(),
  why: z.string(),
  task: z.string(),
  /** The task's run it is about, when the writer names one; "" otherwise. */
  run: z.string(),
  command: z.string(),
  ready_when: z.string(),
  ready_at: z.string(),
  /** Marked as looked at: this id with this ready_at. */
  seen: z.boolean(),
});
export type QueueItem = z.infer<typeof queueItem>;

export const ownerQueueReadRpc = defineRpc({
  name: "owner_queue.read",
  input: z.object({}),
  output: z.object({
    /** Whether a queue file is set in Settings. */
    enabled: z.boolean(),
    ready: z.array(queueItem),
    waiting: z.array(queueItem),
    /** Ready items not marked as seen: the bell's badge. */
    unseen: z.number(),
    /** Why the file cannot be read now, with the last good snapshot still shown; empty when it reads. */
    reason: z.string(),
    /** When the shown snapshot was read (ISO), empty before the first good read. */
    read_at: z.string(),
    /** Open workspaces, each of which gets a bell in its header. */
    workspaces: z.array(z.string()),
    error: z.string(),
  }),
});

export const ownerQueueSeenRpc = defineRpc({
  name: "owner_queue.seen",
  input: z.object({
    /** The items to mark, by id and the ready_at they showed: what the popover showed, not what is there now. */
    items: z.array(z.object({ id: z.string(), ready_at: z.string() })).max(QUEUE_MAX_ITEMS),
  }),
  output: z.object({ ok: z.boolean(), error: z.string() }),
});

const settings = z.object({ path: z.string() });

export const ownerQueueSettingsRpc = defineRpc({
  name: "owner_queue.settings",
  input: z.object({}),
  output: settings.extend({ error: z.string() }),
});

export const ownerQueueSettingsSetRpc = defineRpc({
  name: "owner_queue.settings.set",
  input: settings,
  output: settings.extend({ ok: z.boolean(), error: z.string() }),
});

/** An item's identity for "seen": the same id with a new ready_at is news again. */
export function seenKey(id: string, readyAt: string): string {
  return `${id}\u0000${readyAt}`;
}

/**
 * What the toast says for one poll, and the keys already announced. `announced` is undefined before the first answer, which toasts at most
 * once, and only for unseen items; later answers toast once when a key not announced before is unseen.
 */
export function toastPlan(announced: ReadonlySet<string> | undefined, ready: readonly QueueItem[]): { toast: number; announced: Set<string> } {
  const current = new Set(ready.map((i) => seenKey(i.id, i.ready_at)));
  const unseen = ready.filter((i) => !i.seen);
  if (!announced) return { toast: unseen.length, announced: current };
  const fresh = unseen.some((i) => !announced.has(seenKey(i.id, i.ready_at)));
  return { toast: fresh ? unseen.length : 0, announced: current };
}
