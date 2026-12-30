/**
 * What the space screen's lists show, kept in the screen's location (the `view` param) so another
 * tab, the inspector and "‹ Back" keep it: the filters, and how far each capped list was extended.
 * The words searched for travel apart, as `q`. Pure, so the cases are tested.
 */

import { TASK_FILTERS } from "./api.ts";

export type TaskFilter = (typeof TASK_FILTERS)[number];

export interface ListFilters {
  /** One space of the all-spaces screen; "" for all, and unused on a one-space screen. */
  only: string;
  mine: boolean;
  label: string;
  /** The Tasks tab's picked status; "" for the server's default. */
  status: TaskFilter | "";
  /** The board's archived tasks only. */
  archived: boolean;
}

export const NO_FILTERS: ListFilters = { only: "", mine: false, label: "", status: "", archived: false };

/** How many rows a person asked a capped list for, by list ("board.done", "live.review"). */
export type Extents = Record<string, number>;

export interface ListView {
  filters: ListFilters;
  more: Extents;
}

/** The most a list may be extended to: what the RPC contracts accept. */
export const EXTENT_MAX = 10_000;

export const NO_VIEW: ListView = { filters: NO_FILTERS, more: {} };

/** The `view` param. Never empty, so "‹ Back" to a screen with nothing picked also says so. */
export function encodeView({ filters, more }: ListView): string {
  const picked = Object.fromEntries(Object.entries(filters).filter(([key, value]) => value !== NO_FILTERS[key as keyof ListFilters]));
  return JSON.stringify({ ...picked, ...(Object.keys(more).length ? { more } : {}) });
}

/** A `view` param back; a hand-edited or old one keeps what it can. */
export function decodeView(param: string | undefined): ListView {
  let value: unknown;
  try {
    value = JSON.parse(param || "{}");
  } catch {
    return NO_VIEW;
  }
  if (!value || typeof value !== "object") return NO_VIEW;
  const v = value as Record<string, unknown>;
  const text = (key: string) => (typeof v[key] === "string" ? (v[key] as string) : "");
  const status = text("status") as TaskFilter;
  const more = Object.entries(v.more && typeof v.more === "object" ? v.more : {}).filter(
    (entry): entry is [string, number] => Number.isInteger(entry[1]) && (entry[1] as number) > 0 && (entry[1] as number) <= EXTENT_MAX,
  );
  return {
    filters: { only: text("only"), mine: v.mine === true, label: text("label"), status: TASK_FILTERS.includes(status) ? status : "", archived: v.archived === true },
    more: Object.fromEntries(more),
  };
}

/** The views that list tasks, and which filters each applies. The map and the live lists narrow by space only. */
const APPLIED: Record<string, readonly (keyof ListFilters | "query")[]> = {
  board: ["only", "mine", "label", "query", "archived"],
  tasks: ["only", "mine", "label", "query", "status"],
  inbox: ["only", "mine", "label", "query"],
  live: ["only"],
  decisions: ["only"],
  execution: ["only"],
  map: ["only"],
  lines: ["only"],
  features: ["only"],
};

/**
 * The filters in force on a view, in words: those it applies, and those kept for other views that it
 * does not. Both empty on a view that lists no tasks, and with nothing picked. `oneSpace`: the screen
 * is one space's, so the space filter is not in force anywhere.
 */
export function describeFilters(view: string, filters: ListFilters, query: string, oneSpace: boolean): { applied: string[]; ignored: string[] } {
  const takes = APPLIED[view];
  const out = { applied: [] as string[], ignored: [] as string[] };
  if (!takes) return out;
  const words = query.trim();
  const picked: [keyof ListFilters | "query", string][] = [
    ["only", !oneSpace && filters.only ? `space ${filters.only}` : ""],
    ["mine", filters.mine ? "Mine" : ""],
    ["label", filters.label ? `label ${filters.label}` : ""],
    ["status", filters.status ? `status ${filters.status.replace("_", " ")}` : ""],
    ["archived", filters.archived ? "archived only" : ""],
    ["query", words ? `matching «${words}»` : ""],
  ];
  for (const [key, text] of picked) if (text) out[takes.includes(key) ? "applied" : "ignored"].push(text);
  return out;
}

/** Everything picked, in words: what a reset drops. */
export function pickedFilters(filters: ListFilters, query: string, oneSpace: boolean): string[] {
  const { applied, ignored } = describeFilters("board", filters, query, oneSpace);
  return [...applied, ...ignored];
}
