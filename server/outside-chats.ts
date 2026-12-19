import type { OutsideChat } from "../shared/chats.ts";
import { type ListedAgent, subState } from "./chats.ts";
import type { PaseoApi } from "./paseo.ts";
import type { RunStore } from "./runner/runs.ts";
import { PARENT_AGENT_LABEL } from "./wait.ts";

/**
 * Chats of this Mac's Paseo that work on a card without the dashboard (JOBBY-8DE2P): a session a person
 * opened, or a hub, that took a card on its own. The plan records nothing of such work, so a start would
 * make a second run of it. A chat counts when it is not archived, the dashboard did not start it (no
 * `dashboard` label, no run of this Mac, no sub-agent of either), and the card's id stands in its
 * title, its workspace's name or its branch, in either case; a branch carries the id in its slug
 * (`task/jobby-8de2p-fix-x`). Only this Mac's daemon is asked: the claim in the plan stays the last
 * barrier between Macs. Archiving the chat (or renaming it) frees the card.
 */

const PAGE = 200;
const PAGES = 25;
/** How far up a sub-agent's parents are followed to a chat the dashboard started. */
const DEPTH = 5;
/** A listing this young answers a read again: a set of starts, or a screen, asks for it more than once. */
export const FRESH_MS = 2_000;

interface Entry {
  agent: ListedAgent;
  project?: { workspaceName?: string | null; checkout?: { currentBranch?: string | null } | null } | null;
}

export interface OutsideChatsOptions {
  paseo: () => PaseoApi | undefined;
  runs: () => RunStore | undefined;
  now?: () => number;
  log?: (message: string) => void;
}

/** What a read of the listing says: the chats are known, or why they are not. */
export type OutsideRead = { ok: true } | { ok: false; error: string };

const wordChar = /[a-z0-9]/;

/**
 * Whether `text` names the task: its id in either case, as a whole word (not inside a longer id or
 * word), with `_` read as `-`. The id of a branch slug is followed by `-` and the rest of the slug.
 */
export function namesTask(text: string, id: string): boolean {
  const hay = text.toLowerCase().replaceAll("_", "-");
  const needle = id.toLowerCase();
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    if (!wordChar.test(hay[at - 1] ?? "") && !wordChar.test(hay[at + needle.length] ?? "")) return true;
  }
  return false;
}

export class OutsideChats {
  private entries: Entry[] = [];
  private readAt = Number.NEGATIVE_INFINITY;
  /** The pass under way and when it began: a read takes it only when it began within the age the read allows. */
  private inflight: { at: number; promise: Promise<OutsideRead> } | undefined;
  /** Moves on `invalidate`: a pass that began before it is not remembered as a fresh listing. */
  private generation = 0;
  /** The last failure, "" after a pass that worked. */
  error = "";
  /** Whether a pass has worked yet: before that nothing is known of any chat. */
  loaded = false;
  private readonly options: OutsideChatsOptions;

  constructor(options: OutsideChatsOptions) {
    this.options = options;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /**
   * A listing no older than `maxAgeMs`: the last one, a pass under way that began within that age, or a
   * new pass (after the one under way, so passes never overlap). A failed read is said, never hidden by an old listing.
   */
  read(maxAgeMs = FRESH_MS): Promise<OutsideRead> {
    const now = this.now();
    if (this.loaded && !this.error && now - this.readAt < maxAgeMs) return Promise.resolve({ ok: true });
    if (this.inflight && now - this.inflight.at <= maxAgeMs) return this.inflight.promise;
    const before = this.inflight?.promise;
    const entry = { at: now, promise: (async () => (await before, this.load(now)))() };
    this.inflight = entry;
    void entry.promise.finally(() => {
      if (this.inflight === entry) this.inflight = undefined;
    });
    return entry.promise;
  }

  /** For a read that cannot wait: the last listing at once; an old one starts a pass in the background. */
  peek(maxAgeMs = 10_000): void {
    if (!this.inflight && (!this.loaded || this.now() - this.readAt >= maxAgeMs)) void this.read(0).catch(() => undefined);
  }

  /** Forgets the listing: the next read asks Paseo (a chat was just archived or started). */
  invalidate(): void {
    this.generation += 1;
    this.readAt = Number.NEGATIVE_INFINITY;
  }

  private async load(began: number): Promise<OutsideRead> {
    const generation = this.generation;
    const paseo = this.options.paseo();
    if (!paseo) return this.fail("Paseo has not connected to Paseo Dash yet");
    try {
      const entries: Entry[] = [];
      let cursor: string | undefined;
      for (let page = 0; ; page += 1) {
        if (page >= PAGES) {
          this.options.log?.(`chats outside the dashboard: Paseo lists more than ${PAGES * PAGE} open agents; the rest are not read`);
          break;
        }
        // Archived agents are left out by Paseo's default; the latest first, so that past the limit the oldest are the ones missing.
        const answer = (await paseo.agents.list({
          filter: { includeBackground: true },
          sort: [{ key: "updated_at", direction: "desc" }],
          page: { limit: PAGE, ...(cursor ? { cursor } : {}) },
        } as never)) as { entries?: Entry[]; pageInfo?: { nextCursor?: string | null } };
        for (const entry of answer.entries ?? []) if (entry.agent?.id && !entry.agent.archivedAt) entries.push(entry);
        cursor = answer.pageInfo?.nextCursor ?? undefined;
        if (!cursor) break;
      }
      this.entries = entries;
      // The listing is as of the pass's start; one an invalidate overtook is used but not trusted as fresh.
      this.readAt = generation === this.generation ? began : Number.NEGATIVE_INFINITY;
      this.error = "";
      this.loaded = true;
      return { ok: true };
    } catch (error) {
      return this.fail(String((error as Error)?.message ?? error));
    }
  }

  private fail(error: string): OutsideRead {
    this.error = error;
    // A failed pass counts as a read for peek (no storm against a Paseo that does not answer); read() asks again.
    this.readAt = this.now();
    return { ok: false, error };
  }

  /** Whether the dashboard started the agent, or one of its parents (a sub-agent of a run's agent). */
  private startedHere(agent: ListedAgent, byId: Map<string, Entry>, store: RunStore | undefined): boolean {
    let current: ListedAgent | undefined = agent;
    for (let depth = 0; current && depth <= DEPTH; depth += 1) {
      if (current.labels?.dashboard === "1" || store?.byAgent(current.id)) return true;
      const parent: string | undefined = current.labels?.[PARENT_AGENT_LABEL];
      current = parent ? (byId.get(parent)?.agent ?? (store?.byAgent(parent) ? ({ id: parent, labels: { dashboard: "1" } } as ListedAgent) : undefined)) : undefined;
    }
    return false;
  }

  /** The open chats outside the dashboard that name the task, as of the last listing, working ones first. */
  of(task: string): OutsideChat[] {
    const store = this.options.runs();
    const byId = new Map(this.entries.map((entry) => [entry.agent.id, entry]));
    const found: OutsideChat[] = [];
    for (const entry of this.entries) {
      const title = entry.agent.title ?? "";
      const workspace = entry.project?.workspaceName ?? "";
      const branch = entry.project?.checkout?.currentBranch ?? "";
      const matched = (
        [
          ["title", title],
          ["workspace", workspace],
          ["branch", branch],
        ] as const
      )
        .filter(([, text]) => text && namesTask(text, task))
        .map(([name]) => name);
      if (!matched.length || this.startedHere(entry.agent, byId, store)) continue;
      found.push({ chat_id: entry.agent.id, title, state: subState(entry.agent), workspace, branch, matched: [...matched] });
    }
    const order = ["needs_input", "working", "idle", "failed", "closed"];
    return found.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || a.chat_id.localeCompare(b.chat_id));
  }
}
