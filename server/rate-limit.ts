import type { PaseoApi } from "./paseo.ts";

/**
 * A provider's usage limit as the autopilot meets it (JOBBY-AH5Z0): an agent's turn that failed on
 * the limit, and when the limit resets. The autopilot holds every start on that provider until then, so a queue
 * waits out the limit instead of starting task after task into it, and starts again after the reset.
 *
 * Where the reset time comes from, most trusted first:
 * - the failed turn's own error text, when it names the reset ("…|1763215200", "resets 7pm (Europe/Kyiv)");
 * - Paseo's usage report (`providers.listUsage`): a window of the agent's provider used up, with its
 *   `resetsAt`; Paseo answers "Usage is off on this host" when the user has not turned usage on;
 * - neither: a bounded backoff (BACKOFF_MIN), doubled each time a start after a hold meets the limit again.
 *
 * The usage floor (JOBBY-JF114, floorVerdict) is the other half, before any limit is met: an automatic
 * start waits while the same report says less than the owner's share of the limit is left.
 */

/**
 * Errors of a turn that hit a usage or rate limit. Neither an overloaded provider (529) nor a full
 * context window ("Context limit reached") is one: waiting does not help the first, a reset not the second.
 */
const LIMIT = /usage limit|rate[ _-]?limit|hit your (?:usage )?limit|(?:session|weekly|\d+-hour|hourly|daily|opus|sonnet) limit|\b429\b|too many requests|quota exceeded/i;

export function isRateLimit(text: string | undefined): boolean {
  return Boolean(text && LIMIT.test(text));
}

/** Minutes a hold lasts with no reset time known, by how many holds in a row met the limit (the last one repeats). */
export const BACKOFF_MIN = [15, 30, 60, 120, 240] as const;

export function backoffMs(strikes: number): number {
  return BACKOFF_MIN[Math.min(Math.max(strikes, 1), BACKOFF_MIN.length) - 1]! * 60_000;
}

/** A reset further away than this is not believed: no provider window is longer than a week. */
const MAX_AHEAD_MS = 8 * 24 * 3_600_000;

function plausible(at: Date, now: Date): Date | undefined {
  const ms = at.getTime() - now.getTime();
  return Number.isFinite(ms) && ms > 0 && ms <= MAX_AHEAD_MS ? at : undefined;
}

/** The wall clock in `timeZone` (an IANA name), or undefined when the name is not one. */
function clockIn(now: Date, timeZone: string | undefined): { h: number; m: number } | undefined {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(now);
    const h = Number(parts.find((p) => p.type === "hour")?.value);
    const m = Number(parts.find((p) => p.type === "minute")?.value);
    return Number.isFinite(h) && Number.isFinite(m) ? { h, m } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The reset an error text names: a Unix time after a bar (Claude Code's "Claude AI usage limit
 * reached|<seconds>"), or a clock time after "resets" with an optional time zone in brackets, read as
 * its next occurrence; undefined when it names none that can be read.
 */
export function resetFrom(text: string | undefined, now: Date): Date | undefined {
  if (!text) return undefined;
  const epoch = /\|\s*(\d{10})\b/.exec(text);
  if (epoch) return plausible(new Date(Number(epoch[1]) * 1000), now);
  const clock = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i.exec(text);
  if (!clock) return undefined;
  let h = Number(clock[1]);
  const m = Number(clock[2] ?? 0);
  const half = clock[3]?.toLowerCase();
  if (half && (h < 1 || h > 12)) return undefined;
  if (half === "pm" && h !== 12) h += 12;
  if (half === "am" && h === 12) h = 0;
  if (h > 23 || m > 59) return undefined;
  const nowAt = clockIn(now, clock[4]?.trim());
  if (!nowAt) return undefined;
  let minutes = h * 60 + m - (nowAt.h * 60 + nowAt.m);
  if (minutes <= 0) minutes += 24 * 60;
  const at = new Date(now.getTime() + minutes * 60_000);
  at.setUTCSeconds(0, 0);
  return plausible(at, now);
}

export type UsageReading = { resetsAt: Date; window: string } | { unavailable: string } | { clear: true };

const USAGE_TIMEOUT_MS = 5_000;

/** One window of an account's plan as Paseo's usage report has it ("Session", "Weekly", "Weekly · Opus"). */
export interface UsageWindow {
  label: string;
  /** Percent; undefined when the report gives the window no number. */
  usedPct?: number;
  remainingPct?: number;
  resetsAt?: Date;
}

/** One account of the provider: the report lists every login it finds, all under the provider's id. */
export interface UsageAccount {
  name: string;
  /** Why this account's usage could not be read; "" when its windows count. */
  error: string;
  windows: UsageWindow[];
  /**
   * When it was last asked for; undefined when the report does not say. Paseo gives an account no time
   * of its own, so this is the list's: the oldest of every provider's readings.
   */
  readAt?: Date;
}

export type ProviderUsage = { accounts: UsageAccount[] } | { unavailable: string };

interface RawUsage {
  fetchedAt?: string | null;
  providers?: {
    providerId?: string;
    displayName?: string;
    status?: string;
    error?: string | null;
    fetchedAt?: string | null;
    windows?: { label?: string; usedPct?: number | null; remainingPct?: number | null; resetsAt?: string | null }[];
  }[];
}

const numberOf = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function dateOf(value: string | null | undefined): Date | undefined {
  const at = new Date(value ?? "");
  return Number.isFinite(at.getTime()) ? at : undefined;
}

function windowOf(raw: NonNullable<NonNullable<RawUsage["providers"]>[number]["windows"]>[number]): UsageWindow {
  const used = numberOf(raw.usedPct);
  const said = numberOf(raw.remainingPct);
  const left = said ?? (used === undefined ? undefined : 100 - used);
  return {
    label: raw.label || "a window",
    usedPct: used ?? (said === undefined ? undefined : 100 - said),
    remainingPct: left === undefined ? undefined : Math.min(100, Math.max(0, left)),
    resetsAt: dateOf(raw.resetsAt),
  };
}

/**
 * What Paseo's usage report has of `provider` (the provider part of `claude/claude-opus-5-5`), one
 * entry per account, or why it cannot tell. It never waits more than USAGE_TIMEOUT_MS. Paseo caches
 * the report itself (Claude's for 15 minutes), so a reading may be that old.
 */
export async function readProviderUsage(paseo: PaseoApi | undefined, provider: string): Promise<ProviderUsage> {
  const list = (paseo?.providers as { listUsage?: () => Promise<unknown> } | undefined)?.listUsage;
  if (!list) return { unavailable: "this Paseo has no usage report" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = (await Promise.race([
      list.call(paseo!.providers),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("no answer in 5 s")), USAGE_TIMEOUT_MS);
      }),
    ])) as RawUsage;
    const own = (read.providers ?? []).filter((p) => p.providerId === provider || p.providerId?.split("/")[0] === provider);
    if (!own.length) return { unavailable: `the usage report has no ${provider || "provider of the agent"}` };
    return {
      accounts: own.map((p) => ({
        name: p.displayName || provider,
        error: p.status === "available" ? "" : p.error || `the usage report of ${provider} is ${p.status ?? "unknown"}`,
        windows: (p.windows ?? []).map(windowOf),
        readAt: dateOf(p.fetchedAt) ?? dateOf(read.fetchedAt),
      })),
    };
  } catch (error) {
    return { unavailable: String((error as Error)?.message ?? error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The reset of a limit already met: the latest reset of a window used up, `clear` when the report has
 * the provider with nothing used up, or why it cannot tell.
 */
export async function readUsage(paseo: PaseoApi | undefined, provider: string, now: Date): Promise<UsageReading> {
  const read = await readProviderUsage(paseo, provider);
  if ("unavailable" in read) return read;
  const usable = read.accounts.filter((a) => !a.error);
  if (!usable.length) return { unavailable: read.accounts[0]!.error };
  let latest: { resetsAt: Date; window: string } | undefined;
  for (const { windows } of usable) {
    for (const w of windows) {
      if ((w.usedPct ?? 0) < 100) continue;
      const at = w.resetsAt && plausible(w.resetsAt, now);
      if (at && (!latest || at > latest.resetsAt)) latest = { resetsAt: at, window: w.label };
    }
  }
  return latest ?? { clear: true };
}

/**
 * A report older than this is not trusted: twice the 15 minutes Paseo's Claude source keeps one. It is
 * no promise of a fresh number: while Claude refuses Paseo's usage reads, Paseo (0.21.4) goes on
 * giving the last one for up to 30 minutes with the time of the refused read, and nothing here shows it.
 */
export const USAGE_FRESH_MS = 30 * 60_000;

/** A share of 100 as a person reads it, rounded down: 79.96 left is never said as the 80 it is short of. */
const pct = (value: number): string => `${Math.floor(value * 10) / 10}%`;

/** How far ahead of this clock a reading may say it was made and still be believed. */
const CLOCK_SKEW_MS = 5 * 60_000;

/** Where the numbers come from; said with every verdict. */
const SOURCE = "Paseo's usage report";
/** Paseo tells a plugin no login of a new agent, so no account in the report can be matched to it. */
const MATCH = "whether a new agent uses this account is unknown";

/** An account as the text names it: Paseo labels a login by its e-mail, and this text reaches ChatGPT too. */
export const masked = (name: string): string => name.replace(/([^\s(@])[^\s(@]*@/g, "$1…@");

export interface FloorVerdict {
  /** Why an automatic start waits; "" when it may go. */
  hold: string;
  /** What every window has left, for Settings; "" when that is unknown, so `hold` with `left` is a limit known to be short. */
  left: string;
}

/**
 * Whether the usage floor (JOBBY-JF114: an automatic start goes only while at least `floor` percent of
 * the provider's limit is left) lets a start on `provider` go. Every window of the default account counts
 * (the owner's choice, 2026-12-20), and of no other one: the report's first entry of the provider, as
 * Paseo lists the login its own `claude` uses before those of providers the user added and of open chats.
 * A default another plugin picks for new chats (Claude Accounts) is in nothing Paseo offers plugins, so
 * the text names the login that counted. What is left being unknown holds too, as the
 * owner asked for the floor; the text says what is missing and what to do.
 * A window past its reset since the reading has started over and holds nothing. 0 turns it off.
 */
export function floorVerdict(usage: ProviderUsage, provider: string, floor: number, now: Date): FloorVerdict {
  if (floor <= 0) return { hold: "", left: "" };
  // Paseo's client adds "requestType=… code=…" to a refused request: no help to a person.
  const unknown = (why: string, step: string): FloorVerdict => ({
    hold: `automatic ${provider} starts need at least ${floor}% of its usage limit left, and what is left is unknown: ${masked(why).replace(/\s+requestType=.*$/s, "").replace(/\.$/, "")}. ${step}, or turn the usage floor off (Settings → Autopilot). Source: ${SOURCE}`,
    left: "",
  });
  if ("unavailable" in usage) {
    return unknown(usage.unavailable, /usage is off/i.test(usage.unavailable)
      ? "Open Plan usage in Paseo and press Turn on"
      : /^the usage report has no /.test(usage.unavailable)
        ? "Check Plan usage in Paseo; a provider you added yourself is not listed there, so give such a task a profile of a built-in one"
        : "Check Plan usage in Paseo");
  }
  const [account] = usage.accounts;
  if (!account) return unknown("the usage report lists no account", "Check Plan usage in Paseo");
  // Named also when it is the only one labeled: Paseo leaves out a login it cannot read, and the next one is then first.
  const of = usage.accounts.length > 1 || account.name.includes("(") ? `${masked(account.name)}${usage.accounts.length > 1 ? `, the first of ${usage.accounts.length} accounts listed` : ""}: ` : "";
  if (account.error) return unknown(`${of}${account.error}`, "Check that login in Paseo's Plan usage");
  const { readAt } = account;
  if (!readAt) return unknown(`${of}the usage report does not say when it was read`, "Press Refresh in Paseo's Plan usage");
  if (readAt.getTime() - now.getTime() > CLOCK_SKEW_MS) return unknown(`${of}the usage report says it was read at ${readAt.toISOString()}, which is in the future`, "Check this Mac's clock and press Refresh in Paseo's Plan usage");
  if (now.getTime() - readAt.getTime() > USAGE_FRESH_MS) return unknown(`the oldest reading in Paseo's usage report is from ${readAt.toISOString()}, over ${USAGE_FRESH_MS / 60_000} min ago, and Paseo does not say which provider's it is`, "Press Refresh in Paseo's Plan usage");
  if (!account.windows.length) return unknown(`${of}the usage report has no window with a limit`, "Check Plan usage in Paseo");
  const low: string[] = [];
  const left: string[] = [];
  for (const w of account.windows) {
    if (w.resetsAt && w.resetsAt > readAt && w.resetsAt <= now) {
      left.push(`${w.label} started over at ${w.resetsAt.toISOString()}`);
      continue;
    }
    if (w.remainingPct === undefined) return unknown(`${of}the usage report gives no percent for ${w.label}`, "Check Plan usage in Paseo");
    const said = `${w.label} ${pct(w.remainingPct)} left, ${w.resetsAt ? `resets ${w.resetsAt.toISOString()}` : "no reset time given"}`;
    left.push(said);
    if (w.remainingPct < floor) low.push(said);
  }
  const read = `${SOURCE}, read ${readAt.toISOString()}, ${Math.max(0, Math.floor((now.getTime() - readAt.getTime()) / 60_000))} min old; ${MATCH}`;
  return {
    hold: low.length ? `${provider} has less of its usage limit left than the ${floor}% automatic starts need (Settings → Autopilot): ${of}${low.join("; ")}. Source: ${read}` : "",
    left: `${provider}: ${of}${left.join("; ")}. Source: ${read}`,
  };
}
