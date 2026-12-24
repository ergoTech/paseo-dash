import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { ownerQueueReadRpc, ownerQueueSeenRpc, ownerQueueSettingsRpc, ownerQueueSettingsSetRpc } from "../shared/owner-queue.ts";
import { OwnerQueue } from "./owner-queue.ts";
import type { PaseoApi } from "./paseo.ts";

/** The RPCs behind the bell and its Settings row (shared/owner-queue.ts). The file is only read. */

interface Owner {
  dataDir: string;
  owner: boolean;
  ownerReason: string;
}

/** Workspaces are listed at most this often, and this many get a bell. */
const WORKSPACES_FRESH_MS = 30_000;
const WORKSPACES_MAX = 100;
const PAGE = 100;
const PAGES = 2;

interface Entry {
  id: string;
  archivingAt?: string | null;
  status?: string;
}

/** The one queue of this installation, created on first use once the data directory is the owner's. */
export class OwnerQueueHolder {
  private queue: OwnerQueue | undefined;
  private workspacesAt = 0;
  private workspaces: string[] = [];
  private listing: Promise<string[]> | undefined;

  private readonly log: (line: string) => void;

  constructor(log: (line: string) => void = () => undefined) {
    this.log = log;
  }

  get(dashboard: Owner): OwnerQueue | undefined {
    if (!dashboard.owner) return undefined;
    if (!this.queue) {
      this.queue = new OwnerQueue({ dataDir: dashboard.dataDir, log: this.log });
      if (this.queue.movedAside.length) this.log(`owner queue: unreadable settings moved to ${this.queue.movedAside.join(", ")}`);
      this.queue.start();
    }
    return this.queue;
  }

  async openWorkspaces(paseo: PaseoApi, now = Date.now()): Promise<string[]> {
    if (now - this.workspacesAt < WORKSPACES_FRESH_MS) return this.listing ?? this.workspaces;
    this.workspacesAt = now;
    // A read that arrives while the list is being read waits for it, not for the empty one.
    this.listing = this.list(paseo).finally(() => {
      this.listing = undefined;
    });
    return this.listing;
  }

  private async list(paseo: PaseoApi): Promise<string[]> {
    try {
      const ids: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < PAGES; i++) {
        const page = (await paseo.workspaces.list({ page: { limit: PAGE, ...(cursor ? { cursor } : {}) } } as never)) as unknown as {
          entries: Entry[];
          pageInfo?: { nextCursor?: string | null; hasMore?: boolean };
        };
        for (const entry of page.entries) if (entry.id && !entry.archivingAt && entry.status !== "archived") ids.push(entry.id);
        cursor = page.pageInfo?.nextCursor ?? undefined;
        if (!page.pageInfo?.hasMore || !cursor) break;
      }
      this.workspaces = ids.slice(0, WORKSPACES_MAX);
    } catch {
      // The bells already placed stay; the next read tries again.
    }
    return this.workspaces;
  }

  stop(): void {
    this.queue?.stop();
    this.queue = undefined;
  }
}

type Read = RpcOutput<typeof ownerQueueReadRpc>;

export async function readOwnerQueue(holder: OwnerQueueHolder, dashboard: Owner, paseo: PaseoApi): Promise<Read> {
  const empty = { enabled: false, ready: [], waiting: [], unseen: 0, reason: "", read_at: "", workspaces: [] };
  const queue = holder.get(dashboard);
  if (!queue) return { ...empty, error: dashboard.ownerReason };
  await queue.whenRead();
  const view = queue.view();
  return { ...view, workspaces: view.enabled ? await holder.openWorkspaces(paseo) : [], error: "" };
}

export function markOwnerQueueSeen(holder: OwnerQueueHolder, dashboard: Owner, input: RpcInput<typeof ownerQueueSeenRpc>): RpcOutput<typeof ownerQueueSeenRpc> {
  const queue = holder.get(dashboard);
  if (!queue) return { ok: false, error: dashboard.ownerReason || "Paseo Dash has not started" };
  try {
    queue.markSeen(input.items);
  } catch (error) {
    return { ok: false, error: `not saved: ${String((error as Error)?.message ?? error)}` };
  }
  return { ok: true, error: "" };
}

export function readOwnerQueueSettings(holder: OwnerQueueHolder, dashboard: Owner): RpcOutput<typeof ownerQueueSettingsRpc> {
  const queue = holder.get(dashboard);
  return { path: queue?.getPath() ?? "", error: queue ? "" : dashboard.ownerReason };
}

export async function writeOwnerQueueSettings(
  holder: OwnerQueueHolder,
  dashboard: Owner,
  input: RpcInput<typeof ownerQueueSettingsSetRpc>,
): Promise<RpcOutput<typeof ownerQueueSettingsSetRpc>> {
  const queue = holder.get(dashboard);
  if (!queue) return { path: "", ok: false, error: dashboard.ownerReason || "Paseo Dash has not started" };
  try {
    await queue.setPath(input.path);
  } catch (error) {
    return { path: queue.getPath(), ok: false, error: `not saved: ${String((error as Error)?.message ?? error)}` };
  }
  return { path: queue.getPath(), ok: true, error: "" };
}
