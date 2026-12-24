/**
 * The space screen's tabs and the pilot grouping over them (04-ux.md, Grouped navigation): Decisions,
 * Execution, Plan and Releases. Every view keeps its `tab` route, so a deep link, "‹ Back" and a
 * sidebar shortcut lead to the same view with the grouping on or off. The grouping is this machine's
 * choice, off unless turned on. Pure, so the layouts are tested.
 */

/** `decisions` and `execution` are views of the grouping only; the others are the classic tabs. */
export const SPACE_TABS = ["decisions", "inbox", "execution", "live", "lines", "board", "features", "map", "tasks", "projects", "team", "roadmap"] as const;
export type SpaceTab = (typeof SPACE_TABS)[number];

export const TAB_LABELS: Record<SpaceTab, string> = {
  decisions: "To decide",
  inbox: "Inbox",
  execution: "Starts",
  live: "Live",
  lines: "Lines",
  board: "Board",
  features: "Features",
  map: "Map",
  tasks: "Tasks",
  projects: "Projects",
  team: "People & labels",
  roadmap: "Roadmap",
};

export const NAV_GROUPS = ["decisions", "execution", "plan", "releases"] as const;
export type NavGroup = (typeof NAV_GROUPS)[number];

export const GROUP_LABELS: Record<NavGroup, string> = { decisions: "Decisions", execution: "Execution", plan: "Plan", releases: "Releases" };

const GROUP_VIEWS: Record<NavGroup, readonly SpaceTab[]> = {
  decisions: ["decisions", "inbox"],
  execution: ["execution", "live"],
  plan: ["lines", "board", "features", "map", "tasks", "projects", "team"],
  releases: ["roadmap"],
};

const WIDE: readonly SpaceTab[] = ["board", "map", "live", "tasks", "inbox", "roadmap", "projects", "team"];
const COMPACT: readonly SpaceTab[] = ["lines", "board", "features", "map", "live", "tasks", "inbox", "roadmap", "projects", "team"];

/** Views that act on one space: the all-spaces screen has none of them. */
const ONE_SPACE: ReadonlySet<SpaceTab> = new Set(["projects", "team"]);

export interface Layout {
  compact: boolean;
  allSpaces: boolean;
  /** Undefined while this machine's choice is not read yet. */
  grouped: boolean | undefined;
}

/** The views this layout offers, as the classic tab row lists them or group by group. */
export function viewsOf({ compact, allSpaces, grouped }: Layout): SpaceTab[] {
  const classic = compact ? COMPACT : WIDE;
  const views = grouped
    ? NAV_GROUPS.flatMap((group) => GROUP_VIEWS[group].filter((tab) => tab === "decisions" || tab === "execution" || classic.includes(tab)))
    : [...classic];
  return views.filter((tab) => !allSpaces || !ONE_SPACE.has(tab));
}

/** The view a layout opens on when nothing asks for one: the board, or on a phone the lines list. */
export const defaultView = (compact: boolean): SpaceTab => (compact ? "lines" : "board");

/**
 * The view to show for what was asked (a link's `tab` or a tap). A view of the grouping asked while the
 * grouping is off shows Live, which lists what waits and what runs; asked before the choice is read, it
 * is kept. A view this layout does not have falls back to the default.
 */
export function resolveView(chosen: string | undefined, layout: Layout): SpaceTab {
  const views = viewsOf(layout);
  if (chosen === "decisions" || chosen === "execution") return layout.grouped === false ? "live" : chosen;
  const found = views.find((tab) => tab === chosen);
  return found ?? defaultView(layout.compact);
}

export const groupOf = (tab: SpaceTab): NavGroup => NAV_GROUPS.find((group) => GROUP_VIEWS[group].includes(tab))!;

/** The views of one group in this layout, in the group's order. */
export const groupViews = (group: NavGroup, layout: Layout): SpaceTab[] => viewsOf({ ...layout, grouped: true }).filter((tab) => groupOf(tab) === group);

/**
 * Where a group's tab leads: the view of it opened last, else its first. Plan's first view is the one
 * the screen opens on by itself.
 */
export function groupTarget(group: NavGroup, last: SpaceTab | undefined, layout: Layout): SpaceTab {
  const views = groupViews(group, layout);
  if (last && views.includes(last)) return last;
  const own = defaultView(layout.compact);
  return views.includes(own) ? own : views[0]!;
}
