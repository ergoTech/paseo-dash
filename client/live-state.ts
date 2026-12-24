/**
 * What the Live tab may say about what it read, without React or React Native, so it can be tested.
 * An empty list means "nothing" only after a successful read; before one there is nothing to say, and
 * after a later failure the last answer is shown as of its time.
 */

/**
 * - `initial`: no answer yet;
 * - `failed`: no usable answer: the reads fail, or the daemon answered why it cannot;
 * - `ready`: the latest read succeeded;
 * - `stale`: an earlier read succeeded and it is not current any more.
 */
export type LivePhase = "initial" | "failed" | "ready" | "stale";

/** What `liveState` reads of a query's result (@tanstack/react-query). */
export interface LiveQuery<T> {
  data: T | undefined;
  error: unknown;
  isError: boolean;
  failureCount: number;
  failureReason: unknown;
  errorUpdatedAt: number;
  dataUpdatedAt: number;
  fetchStatus: string;
}

export interface LiveState<T> {
  phase: LivePhase;
  /** The answer whose lists and counts may be shown: only in `ready` and `stale`. */
  data: T | undefined;
  /** When that answer arrived (ms); 0 without one. */
  at: number;
  /** Why it is `failed` or `stale`. */
  reason: string;
}

const UNREACHABLE = "the daemon does not answer";

const said = (error: unknown) => String((error as Error)?.message ?? error);

/** `reachable`: whether the change poll (client/changes-poll.ts) gets answers. */
export function liveState<T extends { error: string }>(query: LiveQuery<T>, reachable = true): LiveState<T> {
  const { data } = query;
  const broken = query.isError || query.failureCount > 0 || query.fetchStatus === "paused" || !reachable;
  // While a retry is in flight the query drops `error`; the failed attempt's own words stay here.
  const cause = query.error ?? query.failureReason;
  const reason = !broken ? "" : cause ? said(cause) : UNREACHABLE;
  // An answer that says why it cannot answer holds no lists: its zeros are not "nothing".
  if (data?.error) return { phase: "failed", data: undefined, at: 0, reason: data.error };
  if (data) return { phase: broken ? "stale" : "ready", data, at: query.dataUpdatedAt, reason };
  // A retry of a read that never succeeded goes back to pending; it stays failed meanwhile.
  const failed = broken || query.errorUpdatedAt > 0;
  return { phase: failed ? "failed" : "initial", data: undefined, at: 0, reason: failed ? reason || "the last read failed; reading again" : "" };
}

/** "14:03", or "24 Nov 14:03" when it was not today; "" for no time. */
export function syncedAt(iso: string, now = new Date()): string {
  const at = new Date(iso);
  if (!iso || Number.isNaN(at.getTime())) return "";
  const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  if (at.toDateString() === now.toDateString()) return time;
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][at.getMonth()];
  return `${at.getDate()} ${month} ${time}`;
}

/** A plan's sync trouble, as spaces.list reports it. */
export interface SpaceSyncState {
  key: string;
  name: string;
  pending: number;
  error: string;
  last_sync: string;
}

export interface SyncProblem {
  /** Beside each card of the space. */
  mark: string;
  /** Once, above the lists. */
  text: string;
  /** False for a push that is only waiting. */
  failed: boolean;
}

/** The spaces on view whose plan is not in step with its repository, by key. */
export function syncProblems(spaces: SpaceSyncState[], scope: string, time: (iso: string) => string): Map<string, SyncProblem> {
  const problems = new Map<string, SyncProblem>();
  for (const space of spaces) {
    // As the overview matches it: by key or by name.
    const wanted = scope.trim().toLowerCase();
    if (wanted && space.key.toLowerCase() !== wanted && space.name.toLowerCase() !== wanted) continue;
    const { key, pending, error } = space;
    const changes = `${pending} change${pending === 1 ? "" : "s"}`;
    if (pending && error) problems.set(key, { mark: "⚠ plan not pushed", text: `${key}: ${changes} not pushed: ${error}`, failed: true });
    else if (pending) problems.set(key, { mark: "push pending", text: `${key}: ${changes} waiting to be pushed; other machines do not see ${pending === 1 ? "it" : "them"} yet.`, failed: false });
    else if (error) {
      const since = time(space.last_sync);
      problems.set(key, { mark: "⚠ plan not synced", text: `${key}: the plan is not synced${since ? ` since ${since}` : ""}: ${error}`, failed: true });
    }
  }
  return problems;
}
