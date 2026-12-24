import { type FSWatcher, watch } from "node:fs";
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { QUEUE_FIELD_MAX, QUEUE_MAX_BYTES, QUEUE_MAX_ITEMS, QUEUE_POLL_MS, type QueueItem } from "../shared/owner-queue.ts";
import { readJsonFile, writeJsonFile } from "./json-file.ts";

/**
 * The owner's queue file (shared/owner-queue.ts): read on a timer, never written, never executed.
 * Everything in it is data: the text is cut to its limits and shown as text. A file that cannot be
 * read leaves the last good snapshot in place with the reason beside it.
 */

export type ParsedQueue = { ok: true; items: ParsedItem[] } | { ok: false; reason: string };
export type ParsedItem = Omit<QueueItem, "seen"> & { state: "ready" | "waiting" };

/**
 * Control characters other than newline and tab, zero-width and bidirectional marks are dropped from
 * file text: a command must read as what Copy puts on the clipboard.
 */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

function text(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const clean = value.replace(CONTROL, "");
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * Validates the file's text. A file that is not the shape (not JSON, not an object, version other than
 * 1, `items` not an array, more than QUEUE_MAX_ITEMS) is refused whole. One item that is not usable
 * (no id, title or state, an unknown state, a repeated id) is skipped; `done` and `dropped` items are
 * dropped here because the owner has nothing to do with them. `verify` and every other field are ignored.
 */
export function parseOwnerQueue(source: string, bytes = Buffer.byteLength(source)): ParsedQueue {
  if (bytes > QUEUE_MAX_BYTES) return { ok: false, reason: `the file is larger than ${QUEUE_MAX_BYTES / 1024} KB` };
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch {
    // Node's message quotes the start of the text: a wrong file (a .env) must not reach the screen or the log.
    return { ok: false, reason: "not valid JSON" };
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) return { ok: false, reason: "the top level is not an object" };
  const root = json as Record<string, unknown>;
  if (root.version !== 1) return { ok: false, reason: `version is ${typeof root.version === "number" || typeof root.version === "string" ? String(root.version).slice(0, 20) : "missing"}, not 1` };
  if (!Array.isArray(root.items)) return { ok: false, reason: "items is not a list" };
  if (root.items.length > QUEUE_MAX_ITEMS) return { ok: false, reason: `more than ${QUEUE_MAX_ITEMS} items` };
  const items: ParsedItem[] = [];
  const ids = new Set<string>();
  for (const raw of root.items) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    // An id over its limit is not cut: two long ids with one prefix would become one.
    if (typeof r.id === "string" && r.id.length > QUEUE_FIELD_MAX.id) continue;
    const id = text(r.id, QUEUE_FIELD_MAX.id).trim();
    const title = text(r.title, QUEUE_FIELD_MAX.title).trim();
    const state = r.state;
    if (!id || !title || ids.has(id)) continue;
    if (state !== "ready" && state !== "waiting") continue; // done, dropped or unknown: not shown
    ids.add(id);
    items.push({
      id,
      title,
      state,
      why: text(r.why, QUEUE_FIELD_MAX.why),
      task: text(r.task, QUEUE_FIELD_MAX.task),
      // Compared, never shown: one over its limit is dropped, not cut into another run's id.
      run: typeof r.run === "string" && r.run.length <= QUEUE_FIELD_MAX.run ? text(r.run, QUEUE_FIELD_MAX.run).trim() : "",
      command: text(r.command, QUEUE_FIELD_MAX.command),
      ready_when: text(r.ready_when, QUEUE_FIELD_MAX.ready_when),
      ready_at: text(r.ready_at, QUEUE_FIELD_MAX.ready_at),
    });
  }
  return { ok: true, items };
}

/** Reads at most QUEUE_MAX_BYTES + 1 bytes of a regular file; a path that is not one is a reason. */
export async function readQueueFile(path: string): Promise<ParsedQueue> {
  if (!isAbsolute(path)) return { ok: false, reason: "the path is not absolute" };
  let handle;
  try {
    // Before opening: opening a FIFO would wait for a writer and stop every later read.
    const before = await stat(path);
    if (!before.isFile()) return { ok: false, reason: "the path is not a file" };
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return { ok: false, reason: code === "ENOENT" ? "the file does not exist" : `cannot open it (${code ?? String(error).slice(0, 80)})` };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { ok: false, reason: "the path is not a file" };
    if (stat.size > QUEUE_MAX_BYTES) return { ok: false, reason: `the file is larger than ${QUEUE_MAX_BYTES / 1024} KB` };
    const buffer = Buffer.alloc(QUEUE_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return parseOwnerQueue(buffer.subarray(0, bytesRead).toString("utf8"), bytesRead);
  } catch (error) {
    return { ok: false, reason: `cannot read it (${String((error as Error)?.message ?? error).slice(0, 120)})` };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

const settingsSchema = z.object({ version: z.literal(1), path: z.string() });
const seenSchema = z.object({ version: z.literal(1), seen: z.record(z.string(), z.string()) });
const SEEN_MAX = 1000;

export interface OwnerQueueOptions {
  dataDir: string;
  now?: () => number;
  /** Test seams. */
  read?: (path: string) => Promise<ParsedQueue>;
  poll?: number;
  log?: (line: string) => void;
}

export interface QueueView {
  enabled: boolean;
  ready: QueueItem[];
  waiting: QueueItem[];
  unseen: number;
  reason: string;
  read_at: string;
}

/** The setting, the last good snapshot, the poll that refreshes it and the "seen" marks. */
export class OwnerQueue {
  private readonly settingsPath: string;
  private readonly seenPath: string;
  private readonly now: () => number;
  private readonly readFile: (path: string) => Promise<ParsedQueue>;
  private readonly pollMs: number;
  private readonly log: (line: string) => void;
  private path = "";
  private seen = new Map<string, string>();
  private good: ParsedItem[] = [];
  private goodAt = "";
  private reason = "";
  private lastLogged = "";
  private timer: ReturnType<typeof setInterval> | undefined;
  private watcher: FSWatcher | undefined;
  private watching = "";
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private inflight: Promise<void> | undefined;
  private again = false;
  private stopped = false;
  private first: Promise<void> | undefined;
  /** Set when a file in the data directory could not be read and was moved aside. */
  readonly movedAside: string[] = [];

  constructor(options: OwnerQueueOptions) {
    this.settingsPath = join(options.dataDir, "owner-queue.json");
    this.seenPath = join(options.dataDir, "owner-queue-seen.json");
    this.now = options.now ?? Date.now;
    this.readFile = options.read ?? readQueueFile;
    this.pollMs = options.poll ?? QUEUE_POLL_MS;
    this.log = options.log ?? (() => undefined);
    const settings = readJsonFile(this.settingsPath, settingsSchema, () => ({ version: 1 as const, path: "" }));
    const seen = readJsonFile(this.seenPath, seenSchema, () => ({ version: 1 as const, seen: {} }));
    for (const read of [settings, seen]) if (read.movedAside) this.movedAside.push(read.movedAside);
    this.path = settings.value.path;
    this.seen = new Map(Object.entries(seen.value.seen));
  }

  getPath(): string {
    return this.path;
  }

  /** Saves the path (empty turns the bell off) and reads the file now. Throws when it cannot be saved. */
  async setPath(path: string): Promise<void> {
    const next = path.trim();
    if (next && !isAbsolute(next)) throw new Error("the path must be absolute");
    if (next.length > 1024) throw new Error("the path is too long");
    writeJsonFile(this.settingsPath, { version: 1, path: next });
    this.path = next;
    this.good = [];
    this.goodAt = "";
    this.reason = "";
    this.lastLogged = "";
    this.unwatch();
    await this.refresh();
  }

  /** Starts the timer; the watcher is only a faster path. Safe to call twice. */
  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.refresh(), this.pollMs);
    this.timer.unref?.();
    this.first = this.refresh();
  }

  /** Settles when the first read after start has finished, so an early answer is not an empty one. */
  whenRead(): Promise<void> {
    return this.first ?? Promise.resolve();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = undefined;
    this.unwatch();
  }

  /** One read at a time; a request made during a read runs once more after it. */
  refresh(): Promise<void> {
    if (this.inflight) {
      this.again = true;
      return this.inflight;
    }
    this.inflight = this.load().finally(() => {
      this.inflight = undefined;
      if (this.again && !this.stopped) {
        this.again = false;
        void this.refresh();
      }
    });
    return this.inflight;
  }

  private async load(): Promise<void> {
    const path = this.path;
    if (!path) {
      this.good = [];
      this.reason = "";
      return;
    }
    this.watchFile(path);
    let parsed: ParsedQueue;
    try {
      parsed = await this.readFile(path);
    } catch (error) {
      parsed = { ok: false, reason: `cannot read it (${String((error as Error)?.message ?? error).slice(0, 120)})` };
    }
    // The setting moved while the file was read: this answer is for the old path.
    if (path !== this.path) return;
    if (parsed.ok) {
      this.good = parsed.items;
      this.goodAt = new Date(this.now()).toISOString();
      this.reason = "";
      this.lastLogged = "";
    } else {
      this.reason = `файл не читається: ${parsed.reason}`;
      // One line per distinct reason, not one per poll.
      if (this.reason !== this.lastLogged) {
        this.lastLogged = this.reason;
        this.log(`owner queue ${path}: ${parsed.reason}`);
      }
    }
  }

  private watchFile(path: string): void {
    if (this.watcher && this.watching === path) return;
    this.unwatch();
    try {
      // The directory, not the file: the writer replaces the file by rename.
      const name = basename(path);
      const watcher = watch(dirname(path), { persistent: false }, (_event, changed) => {
        if (changed && changed !== name) return;
        if (this.debounce) clearTimeout(this.debounce);
        this.debounce = setTimeout(() => void this.refresh(), 300);
        this.debounce.unref?.();
      });
      watcher.on("error", () => this.unwatch());
      this.watcher = watcher;
      this.watching = path;
    } catch {
      // No watcher (missing directory, unsupported): the timer still reads the file.
    }
  }

  private unwatch(): void {
    this.watcher?.close();
    this.watcher = undefined;
    this.watching = "";
  }

  view(): QueueView {
    if (!this.path) return { enabled: false, ready: [], waiting: [], unseen: 0, reason: "", read_at: "" };
    const mark = (i: ParsedItem): QueueItem => {
      const { state: _state, ...rest } = i;
      return { ...rest, seen: this.seen.get(i.id) === i.ready_at };
    };
    const ready = this.good.filter((i) => i.state === "ready").map(mark);
    const waiting = this.good.filter((i) => i.state === "waiting").map(mark);
    return { enabled: true, ready, waiting, unseen: ready.filter((i) => !i.seen).length, reason: this.reason, read_at: this.goodAt };
  }

  /** Marks items as seen, by id and the ready_at they showed. */
  markSeen(items: { id: string; ready_at: string }[]): void {
    const next = new Map(this.seen);
    for (const i of items) {
      // Only an item the snapshot holds with this ready_at: a stale click marks nothing newer.
      if (!this.good.some((g) => g.state === "ready" && g.id === i.id && g.ready_at === i.ready_at)) continue;
      next.delete(i.id);
      next.set(i.id, i.ready_at);
    }
    for (const key of [...next.keys()].slice(0, Math.max(0, next.size - SEEN_MAX))) next.delete(key);
    writeJsonFile(this.seenPath, { version: 1, seen: Object.fromEntries(next) });
    this.seen = next;
  }
}
