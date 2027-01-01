import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Markdown, useToast } from "@getpaseo/plugin/client/ui";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { spaceOfId } from "../shared/across.ts";
import { inboxListRpc, tasksListRpc, TASK_FILTERS } from "../shared/api.ts";
import { spacesListRpc } from "../shared/spaces.ts";
import { mapRpc, type MetroMap } from "../shared/map.ts";
import { uiPrefsRpc, uiPrefsSetRpc, uiRoadmapRpc } from "../shared/ui.ts";
import { GROUP_LABELS, groupOf, groupTarget, groupViews, NAV_GROUPS, type NavGroup, resolveView, type SpaceTab, TAB_LABELS, viewsOf } from "../shared/nav-groups.ts";
import { LIVE_LIMIT, type LiveExtents, overviewRpc, uiLiveRpc, workingMark } from "../shared/overview.ts";
import { decodeView, describeFilters, encodeView, EXTENT_MAX, type Extents, type ListFilters, type ListView, NO_FILTERS, NO_VIEW, pickedFilters } from "../shared/list-view.ts";
import { useChanges, useReachable } from "./changes.ts";
import { liveState, syncedAt, syncProblems } from "./live-state.ts";
import { Button, Chip, FoldSection, ItemRow, LineBadge, LiveStrip, Mark, REFRESH_MS, Section, SpaceTag, type Styles, Tabs, Toggle, useStyles } from "./common.tsx";
import { GLYPH_CHAR, stationStatus } from "./glyphs.ts";
import { glyphStrip, MetroLegend, MetroView } from "./metro.tsx";
import { AbandonedSection } from "./abandoned.tsx";
import { MergeDialog, StatusDialog } from "./actions.tsx";
import { FeatureForm, ReleaseForm, TaskForm, TaskFormFor } from "./forms.tsx";
import { ago, ChatLinks, type NeedsItem, NEEDS_GLYPH, needLabel, ReplyInput, useReply } from "./needs.tsx";
import { DecisionsView } from "./decisions.tsx";
import { ExecutionView } from "./execution.tsx";
import type { ScreenLocation } from "./history.ts";
import { Here, type Inspector as InspectorContext, PeekHere, useArrival, useInspector, useOpen, useShow } from "./nav.ts";
import { CLOSED, current as onView, decode, encode, open, type Peek, type PeekState } from "./peek.ts";
import { Inspector } from "./inspector.tsx";
import { forTheme, isDark } from "./roadmap-theme.ts";
import { ActivitySheet, SpaceActivityFold } from "./activity.tsx";
import { Onboarding } from "./onboarding.tsx";
import { ProjectsTab } from "./projects.tsx";
import { LaconoteImport } from "./laconote.tsx";
import { IssueImport } from "./issues.tsx";
import { LabelChips, SpaceFilter, TaskFilters, useOptionsOf, useSpaceOptions, withColors } from "./labels.tsx";
import { TeamTab } from "./team.tsx";
import { EventsSection } from "./events.tsx";
import { RecapSection } from "./recap.tsx";
import { PLUGIN_NAME } from "../shared/edition.ts";
import { RankButtons } from "./rank.tsx";
import { focusNode, type FocusMemory, rememberFocus, returnFocus, setInert } from "./web.ts";
import { repeatsRow } from "./need-card.ts";
import { NeedCards } from "./reconcile.tsx";
import { AutopilotSection, StartCandidatesSection, StartNextButton } from "./queue.tsx";
import { ReviewSection } from "./ready-review.tsx";
import { ManagedQueueSection } from "./managed-queue.tsx";
import { BoardTab } from "./board.tsx";
import { SyncControl } from "./sync.tsx";
import { TopBar } from "./topbar.tsx";
import type { RecentItem } from "../shared/ui.ts";

/**
 * A space (04-ux.md, Surfaces): the board, the metro map, the live board, the task list, the inbox,
 * the roadmap and the projects. Wide layouts open on the board, the map a tab away (D7). On a phone
 * the full map does not fit, so it opens on the lines list; the board, features and the map stay a
 * tab away (04-ux.md, The line view and the phone). With no space yet it offers to
 * create the plan repository (D18). With several spaces and none asked for, it is the all-spaces
 * view (04-ux.md, All spaces): every space's map as a band, and lists across the spaces with a tag
 * and a filter for the space; writes go to one space, the forms ask which.
 */

type Tab = SpaceTab;
type Theme = PluginScreenProps["theme"];

export function SpaceScreen({ theme, layout, params, navigation }: PluginScreenProps) {
  useChanges();
  const styles = useStyles(theme, layout.compact);
  const readOverview = useRpc(overviewRpc);
  const all = useQuery({ queryKey: ["dashboard", "overview", ""], queryFn: () => readOverview({}), refetchInterval: REFRESH_MS });
  const spaces = all.data?.spaces ?? [];
  const space = params.space ?? (spaces.length === 1 ? spaces[0]!.key : "");
  // Several spaces and none asked for: all of them. A project to add needs one space: it is picked first.
  const allSpaces = !space && spaces.length > 1 && !params.add;
  // This machine's choice to group the tabs (shared/nav-groups.ts); undefined until it is read.
  const readPrefs = useRpc(uiPrefsRpc);
  const prefs = useQuery({ queryKey: ["dashboard", "prefs"], queryFn: () => readPrefs({}), refetchInterval: REFRESH_MS });
  const grouped = prefs.data?.grouped_nav;
  const writePrefs = useRpc(uiPrefsSetRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const classicTabs = async () => {
    try {
      const answer = await writePrefs({ grouped_nav: false });
      if (!answer.ok) toast.error(answer.error);
    } catch (failure) {
      toast.error(`Unknown whether it changed: ${String((failure as Error)?.message ?? failure)}`);
    } finally {
      void queryClient.invalidateQueries({ queryKey: ["dashboard", "prefs"] });
    }
  };
  const nav = { compact: layout.compact, allSpaces, grouped };
  const tabs = viewsOf(nav).map((id) => ({ id, label: TAB_LABELS[id] }));
  const [chosen, setTab] = useState<Tab | undefined>(params.tab as Tab | undefined);
  // Also when the host reuses a mounted screen with new params (Command Center's "Add this project").
  useEffect(() => {
    if (params.tab) setTab(params.tab as Tab);
  }, [params.tab, params.add]);
  // A view from the params, or kept across a wide/compact switch, counts only if this layout has it.
  const tab: Tab = resolveView(chosen, nav);
  // Where each group's tab leads back to: the view of it seen last on this screen.
  const lastViews = useRef<Partial<Record<NavGroup, Tab>>>({});
  lastViews.current[groupOf(tab)] = tab;
  // Command Center's "New task" opens the space with `new: "task"`.
  const [creating, setCreating] = useState<"task" | "feature" | "release" | undefined>();
  // Also when the host reuses a mounted screen with new params.
  useEffect(() => {
    if ((space || allSpaces) && params.new === "task") setCreating("task");
  }, [space, allSpaces, params.new]);
  const stopCreating = () => setCreating(undefined);
  // Command Center's "Import from Laconote" opens the space's inbox with the import sheet; `import`
  // changes on every ask, so a reused screen opens it again.
  const [importing, setImporting] = useState(false);
  useEffect(() => {
    if ((space || allSpaces) && params.import) {
      setTab("inbox");
      setImporting(true);
    }
  }, [space, allSpaces, params.import]);
  // The map's filters live here, not in the map, so "‹ Back" to this screen brings them back.
  const [filters, setFilters] = useState<MapFilters>(() => filtersOf(params));
  useEffect(() => setFilters(filtersOf(params)), [params.group, params.empty, params.done]);
  // The words Board, Tasks and Inbox are filtered by: one query for the three, kept in the screen's
  // location so a tab switch and "‹ Back" keep it.
  const [q, setQ] = useState(params.q ?? "");
  useEffect(() => {
    if (params.q !== undefined) setQ(params.q);
  }, [params.q, params.space]);
  useArrival("space", params);
  // The inspector (client/peek.ts): what it shows travels in `peek`, so a screen opened from it leads
  // back with it open; a link with `peek` opens it, also on a reused screen.
  // The lists' filters and extents, here for the same reason as `q`: every view reads the same ones.
  const [listView, setListView] = useState<ListView>(() => decodeView(params.view));
  useEffect(() => {
    if (params.view !== undefined) setListView(decodeView(params.view));
  }, [params.view, params.space]);
  const setListFilters = useCallback((change: Partial<ListFilters>) => {
    setReset(undefined);
    setListView((v) => ({ ...v, filters: { ...v.filters, ...change } }));
  }, []);
  const setExtent = useCallback((list: string, extent: number) => setListView((v) => ({ ...v, more: { ...v.more, [list]: extent } })), []);
  // What a reset dropped, said until the filters, the words or the tab change.
  const [reset, setReset] = useState<{ text: string; q: string; tab: string }>();
  const [peek, setPeek] = useState<PeekState>(CLOSED);
  useEffect(() => {
    const asked = decode(params.peek);
    if (asked) setPeek((state) => open(state, asked));
  }, [params.peek]);
  const shown = onView(peek);
  // Focus follows the inspector (client/web.ts): into it on each open, back where it was on close.
  const root = useRef<View>(null);
  const head = useRef<View>(null);
  const body = useRef<View>(null);
  const side = useRef<View>(null);
  const opener = useRef<FocusMemory | undefined>(undefined);
  const [opens, setOpens] = useState(0);
  const openPeek = useCallback((entry: Peek) => {
    // Opened from inside the panel, the way back stays the one that opened the panel.
    opener.current = rememberFocus(side.current) ?? opener.current;
    setOpens((n) => n + 1);
    setPeek((state) => open(state, entry));
  }, []);
  const covered = Boolean(shown) && layout.compact;
  // Before the focus effects: what is under the panel must be reachable again when focus returns to it.
  useEffect(() => {
    setInert(head.current, covered);
    setInert(body.current, covered);
  }, [covered]);
  useEffect(() => {
    if (opens) focusNode(side.current);
  }, [opens]);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !shown) {
      returnFocus(opener.current, root.current);
      opener.current = undefined;
    }
    wasOpen.current = Boolean(shown);
  }, [Boolean(shown)]);
  const inspector = useMemo<InspectorContext>(() => ({ open: openPeek, on: shown }), [openPeek, shown]);
  const title = tabs.find((t) => t.id === tab)?.label ?? PLUGIN_NAME;
  const here = useMemo<ScreenLocation>(
    () => ({
      screenId: "space",
      params: { space, tab, group: filters.group, empty: filters.empty ? "" : "off", done: filters.done ? "on" : "", peek: encode(shown), q, view: encodeView(listView) },
      title,
    }),
    [space, tab, filters, title, shown, q, listView],
  );
  const openScreen = useOpen(space || allSpaces ? here : { screenId: "space", params: {}, title: PLUGIN_NAME });

  if (!space && !allSpaces) {
    // What the caller asked for (a new task, a project to add) goes on with the space picked.
    const { notice: _notice, ...rest } = params;
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.title}>
          {PLUGIN_NAME}
        </Text>
        {params.notice ? <Text style={styles.muted}>{params.notice}</Text> : null}
        {all.isError ? <Text style={styles.error}>{`Could not read ${PLUGIN_NAME}: ${String(all.error)}`}</Text> : null}
        {all.data?.error ? <Text style={styles.error}>{all.data.error}</Text> : null}
        {all.data && spaces.length === 0 && !all.data.error ? <Onboarding styles={styles} theme={theme} /> : null}
        {spaces.map((s) => (
          <ItemRow key={s.key} title={`${s.name} (${s.key})`} note={s.synced} onPress={() => openScreen("space", { ...rest, space: s.key })} theme={theme} styles={styles} />
        ))}
      </ScrollView>
    );
  }

  const current = space ? spaces.find((s) => s.key.toLowerCase() === space.toLowerCase()) : undefined;
  const others = spaces.filter((s) => s !== current);
  const choices = allSpaces ? spaces.map((s) => ({ key: s.key, name: s.name })) : undefined;
  const panel = shown ? (
    <Inspector state={peek} onChange={setPeek} filters={filters} here={here} theme={theme} compact={layout.compact} navigation={navigation} />
  ) : null;
  // What the inspector shows, for the search's recent places.
  const remembered: RecentItem | undefined =
    shown?.kind === "task" && shown.title
      ? { kind: "task", id: shown.task, title: shown.title, space: spaceOfId(shown.task) }
      : shown?.kind === "feature" && shown.title
        ? { kind: "feature", id: shown.feature, title: shown.title, space: spaceOfId(shown.feature) }
        : shown?.kind === "line"
          ? { kind: "line", id: shown.project, title: shown.project, space: shown.space }
          : undefined;
  // Another space starts unfiltered; the screen opened says what that dropped.
  const toSpace = (target: string, to?: { tab: Tab; q?: string }) => {
    const dropped = pickedFilters(listView.filters, to?.q === undefined ? q : "", Boolean(space));
    // Said empty, not left out: the host may reuse this mounted screen, which keeps what no param names.
    openScreen("space", { ...(target ? { space: target } : {}), q: "", view: encodeView(NO_VIEW), ...to, ...(dropped.length ? { notice: `Filters not carried over: ${dropped.join(" · ")}.` } : {}) });
  };
  // "Show all" from the search: this screen's Tasks tab when it is the space searched, else that space's,
  // without the filters, so it lists what "Show all" counted.
  const showAll = (target: string, words: string) => {
    if (target !== space) return toSpace(target, { tab: "tasks", q: words });
    const dropped = pickedFilters(listView.filters, "", Boolean(space));
    setReset(dropped.length ? { text: `Filters cleared to list every match: ${dropped.join(" · ")}.`, q: words, tab: "tasks" } : undefined);
    setQ(words);
    setListView((v) => ({ ...v, filters: NO_FILTERS }));
    setTab("tasks");
  };
  const described = describeFilters(tab, listView.filters, q, Boolean(space));
  const clearFilters = () => {
    setReset({ text: `Filters cleared: ${[...described.applied, ...described.ignored].join(" · ")}.`, q: "", tab });
    setListView((v) => ({ ...v, filters: NO_FILTERS }));
    setQ("");
  };
  return (
    <Here value={here}>
      <PeekHere value={inspector}>
        <View ref={root} style={styles.screen}>
          {/* Under the phone's inspector, the screen is hidden from screen readers (inert does it on the web). */}
          <View ref={head} accessibilityElementsHidden={covered} importantForAccessibility={covered ? "no-hide-descendants" : "auto"} style={[styles.content, { paddingBottom: 0, gap: 10 }]}>
            <TopBar here={here} space={space} theme={theme} styles={styles} compact={layout.compact} focus={params.search} remember={remembered} onShowAll={showAll} back={false} />
            {params.notice ? <Text style={styles.muted}>{params.notice}</Text> : null}
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12, flexShrink: 1 }}>
                <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
                  <Text accessibilityRole="header" numberOfLines={1} style={styles.title}>
                    {allSpaces ? "All spaces" : (current?.name ?? space)}
                  </Text>
                  <Text style={styles.muted}>{current?.key ?? ""}</Text>
                  {!allSpaces && spaces.length > 1 ? (
                    <Pressable accessibilityRole="button" accessibilityLabel="Open all spaces" onPress={() => toSpace("")}>
                      <Text style={[styles.muted, { textDecorationLine: "underline" }]}>All</Text>
                    </Pressable>
                  ) : null}
                  {others.map((o) => (
                    <Pressable key={o.key} accessibilityRole="button" accessibilityLabel={`Open space ${o.name}`} onPress={() => toSpace(o.key)}>
                      <Text style={[styles.muted, { textDecorationLine: "underline" }]}>{o.key}</Text>
                    </Pressable>
                  ))}
                </View>
                <LiveStrip space={space} theme={theme} onOpen={setTab} needsTab={grouped ? "decisions" : "live"} />
              </View>
              <View style={[styles.row, { flexWrap: "wrap", flexShrink: 1 }]}>
                <SyncControl space={space} request={params.sync} styles={styles} theme={theme} />
                <Button label="+ Task" onPress={() => setCreating("task")} styles={styles} />
                <Button label="+ Feature" ghost onPress={() => setCreating("feature")} styles={styles} />
                <Button label="+ Release" ghost onPress={() => setCreating("release")} styles={styles} />
              </View>
            </View>
            {grouped ? (
              <View style={{ gap: 4 }}>
                <Tabs
                  tabs={NAV_GROUPS.map((id) => ({ id, label: GROUP_LABELS[id] }))}
                  value={groupOf(tab)}
                  onChange={(group) => setTab(groupTarget(group, lastViews.current[group], nav))}
                  styles={styles}
                  theme={theme}
                />
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <View style={{ flexShrink: 1 }}>
                    {groupViews(groupOf(tab), nav).length > 1 ? (
                      <Tabs small tabs={groupViews(groupOf(tab), nav).map((id) => ({ id, label: TAB_LABELS[id] }))} value={tab} onChange={setTab} styles={styles} theme={theme} />
                    ) : null}
                  </View>
                  <Pressable accessibilityRole="button" accessibilityLabel="Switch back to the classic tabs" onPress={() => void classicTabs()} hitSlop={6}>
                    <Text style={[styles.muted, { textDecorationLine: "underline" }]}>Classic tabs</Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <Tabs tabs={tabs} value={tab} onChange={setTab} styles={styles} theme={theme} />
            )}
            {reset && reset.q === q && reset.tab === tab ? (
              <Text style={styles.muted} accessibilityLiveRegion="polite">
                {reset.text}
              </Text>
            ) : null}
            {described.applied.length || described.ignored.length ? (
              <View style={[styles.row, { flexWrap: "wrap" }]}>
                <Text style={[styles.muted, { flexShrink: 1 }]}>
                  {[described.applied.length ? `Filtered: ${described.applied.join(" · ")}` : "", described.ignored.length ? `Not applied on this view: ${described.ignored.join(" · ")}` : ""].filter(Boolean).join(". ")}
                </Text>
                <Button label="Clear filters" ghost onPress={clearFilters} styles={styles} />
              </View>
            ) : null}
          </View>
          {/* Wide: the inspector beside the tab; phones: over the whole screen (the last child, below). */}
          <View ref={body} accessibilityElementsHidden={covered} importantForAccessibility={covered ? "no-hide-descendants" : "auto"} style={{ flex: 1, flexDirection: "row" }}>
            <View style={{ flex: 1, minWidth: 0 }}>
              {tab === "roadmap" && allSpaces ? (
                <SpacesRoadmaps onSpace={(key) => toSpace(key, { tab: "roadmap" })} spaces={spaces} theme={theme} styles={styles} />
              ) : tab === "map" || tab === "lines" || tab === "features" ? (
                <MapTabs space={space} tab={tab} theme={theme} styles={styles} compact={layout.compact} onProjects={() => setTab("projects")} filters={filters} setFilters={setFilters} only={space ? "" : listView.filters.only} onSpace={toSpace} navigation={navigation} />
              ) : tab === "board" ? (
                <BoardTab space={space} spaces={choices} theme={theme} styles={styles} compact={layout.compact} onNew={() => setCreating("task")} query={q} onQuery={setQ} filters={listView.filters} onFilters={setListFilters} more={listView.more} onMore={setExtent} />
              ) : tab === "decisions" ? (
                <DecisionsView only={listView.filters.only} onOnly={(only) => setListFilters({ only })} space={current?.key ?? space} spaces={choices} theme={theme} styles={styles} navigation={navigation} onView={setTab} />
              ) : tab === "execution" ? (
                <ExecutionView only={listView.filters.only} onOnly={(only) => setListFilters({ only })} space={current?.key ?? space} spaces={choices} theme={theme} styles={styles} onView={setTab} />
              ) : tab === "live" ? (
                <LiveTab space={space} spaces={choices} theme={theme} styles={styles} navigation={navigation} only={listView.filters.only} onOnly={(only) => setListFilters({ only })} more={listView.more} onMore={setExtent} />
              ) : tab === "tasks" ? (
                <TasksTab space={space} spaces={choices} theme={theme} styles={styles} query={q} onQuery={setQ} filters={listView.filters} onFilters={setListFilters} />
              ) : tab === "roadmap" ? (
                <RoadmapTab space={space} styles={styles} theme={theme} />
              ) : tab === "projects" ? (
                <ProjectsTab space={space} highlight={params.add} styles={styles} theme={theme} />
              ) : tab === "team" ? (
                <TeamTab space={space} styles={styles} theme={theme} />
              ) : (
                <InboxTab space={space} spaces={choices} theme={theme} styles={styles} onImport={() => setImporting(true)} query={q} onQuery={setQ} filters={listView.filters} onFilters={setListFilters} />
              )}
            </View>
            {panel && !layout.compact ? <View ref={side} tabIndex={-1} role="region" aria-label="Inspector" style={{ width: INSPECTOR_WIDTH, flexShrink: 0 }}>{panel}</View> : null}
          </View>
          {creating === "task" ? <TaskForm space={space} spaces={choices} initial={{}} open onClose={stopCreating} styles={styles} theme={theme} /> : null}
          {creating === "feature" ? <FeatureForm space={space} spaces={choices} open onClose={stopCreating} styles={styles} theme={theme} /> : null}
          {creating === "release" ? <ReleaseForm space={space} spaces={choices} open onClose={stopCreating} styles={styles} theme={theme} /> : null}
          {importing ? <LaconoteImport space={space} spaces={choices} open onClose={() => setImporting(false)} styles={styles} theme={theme} /> : null}
          {panel && layout.compact ? <View ref={side} tabIndex={-1} role="region" aria-label="Inspector" style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}>{panel}</View> : null}
        </View>
      </PeekHere>
    </Here>
  );
}

/** The inspector's width beside the map on wide layouts. */
const INSPECTOR_WIDTH = 460;

interface MapFilters {
  group: string;
  empty: boolean;
  done: boolean;
}

function filtersOf(params: PluginScreenProps["params"]): MapFilters {
  return { group: params.group ?? "", empty: params.empty !== "off", done: params.done === "on" };
}

/** One space's map, or with `space` empty every space's as bands. */
function useMap(space: string, done: boolean, group: string, empty: boolean) {
  const read = useRpc(mapRpc);
  return useQuery({
    queryKey: ["dashboard", "map", space, done, group, empty],
    queryFn: () => read({ space: space || undefined, done, group: group || undefined, empty }),
    refetchInterval: REFRESH_MS,
  });
}

function MapTabs({ space, tab, theme, styles, compact, onProjects, filters, setFilters, only, onSpace, navigation }: {
  space: string;
  tab: Tab;
  theme: Theme;
  styles: Styles;
  compact: boolean;
  onProjects: () => void;
  filters: MapFilters;
  setFilters: (change: (filters: MapFilters) => MapFilters) => void;
  /** The space filter of the all-spaces lists: only that space's band is drawn. */
  only: string;
  /** Opens one space's screen, saying which filters are not carried over. */
  onSpace: (space: string, to?: { tab: Tab }) => void;
  navigation: PluginScreenProps["navigation"];
}) {
  const openScreen = useOpen();
  const show = useShow();
  const inspector = useInspector();
  const [labels, setLabels] = useState(!compact);
  const { group, empty, done } = filters;
  const setGroup = (value: string) => setFilters((f) => ({ ...f, group: value }));
  const setEmpty = (value: boolean) => setFilters((f) => ({ ...f, empty: value }));
  const setDone = (value: boolean) => setFilters((f) => ({ ...f, done: value }));
  // A line's Paseo workspaces open over the map; they belong to one band's space.
  const [activityFor, setActivityFor] = useState<{ space: string; project: string } | undefined>();
  const query = useMap(space, done, group, empty);
  const map = query.data;
  // All spaces: each space's own map as a band, one under another (04-ux.md, All spaces).
  const banded = !space;
  const maps: MetroMap[] = map ? (banded ? map.bands : [map]) : [];
  const groups = [...new Set(maps.flatMap((m) => m.groups))];
  // A group renamed or emptied elsewhere would leave the map filtered with no chip to clear it.
  useEffect(() => {
    if (map && !map.error && group && !groups.includes(group)) setGroup("");
  }, [map, group]);
  // A failed refresh keeps the last map on screen, with the error above it.
  const failed = query.isError ? <Text style={styles.error}>{`Could not refresh the map: ${String(query.error)}`}</Text> : null;
  if (!map) return failed ? <View style={{ margin: 16 }}>{failed}</View> : <Text style={[styles.muted, { margin: 16 }]}>Loading…</Text>;
  if (map.error) return <Text style={[styles.error, { margin: 16 }]}>{map.error}</Text>;

  // A band whose space has none of the group's lines has nothing to show under that filter.
  const picked = only ? maps.filter((m) => m.space.key === only) : maps;
  const shown = banded && group ? picked.filter((m) => m.lines.length || m.folded.length) : picked;
  const anyStation = maps.some((m) => m.stations.length);
  const band = (m: MetroMap) => {
    const key = m.space.key;
    // A station of one task opens the task; one of several lists them in the inspector.
    const onStation = (stationKey: string, title: string) => {
      const s = m.stations.find((x) => x.key === stationKey);
      if (!s) return;
      if (s.tasks.length === 1) return show.task(s.tasks[0]!.id, { title: s.tasks[0]!.title });
      inspector?.open({ kind: "station", space: key, key: stationKey, project: m.lines[s.row]?.project ?? "", title });
    };
    const noProjects = m.lines.length === 0 && m.folded.length === 0 && !group;
    return (
      <View key={key} style={{ gap: 12 }}>
        {banded ? (
          <Pressable accessibilityRole="button" accessibilityLabel={`Open space ${m.space.name}`} onPress={() => onSpace(key)} style={[styles.row, { paddingTop: 8 }]}>
            <Text accessibilityRole="header" style={styles.heading}>
              {m.space.name}
            </Text>
            <Text style={styles.muted}>{key}</Text>
          </Pressable>
        ) : null}
        {noProjects ? (
          <View style={[styles.card, { gap: 8 }]}>
            <Text style={styles.heading}>No projects yet</Text>
            <Text style={styles.muted}>Each project in Paseo Dash is a line on the map. Add your Paseo projects, or any repository by URL.</Text>
            <Button label="Add projects" onPress={banded ? () => onSpace(key, { tab: "projects" }) : onProjects} styles={styles} />
          </View>
        ) : null}
        {tab === "map" ? (
          <>
            {m.stations.length === 0 && !noProjects ? <Text style={styles.muted}>No accepted tasks yet: triage the inbox, or create a task.</Text> : null}
            <MetroView
              map={m}
              theme={theme}
              labels={labels}
              onStation={onStation}
              onFeature={(feature) => show.feature(feature)}
              onLine={(project) => show.line(key, project)}
              onActivity={(project) => setActivityFor({ space: key, project })}
            />
            {m.folded.length ? <Text style={styles.muted}>{`${m.folded.join(" · ")}: no tasks in view; turn on Empty lines to draw them`}</Text> : null}
          </>
        ) : tab === "lines" ? (
          <LinesList map={m} space={key} styles={styles} theme={theme} />
        ) : (
          <FeatureCards map={m} styles={styles} />
        )}
        <Depot map={m} theme={theme} styles={styles} />
      </View>
    );
  };
  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingTop: 12 }]}>
      {failed}
      {(tab === "map" || tab === "lines") && groups.length ? (
        <View style={[styles.row, { flexWrap: "wrap" }]}>
          <Chip label="All" active={!group} onPress={() => setGroup("")} styles={styles} />
          {groups.map((g) => (
            <Chip key={g} label={g} active={g === group} onPress={() => setGroup(g === group ? "" : g)} styles={styles} />
          ))}
        </View>
      ) : null}
      {tab === "map" ? (
        <View style={[styles.row, { flexWrap: "wrap", justifyContent: "flex-end" }]}>
          <View style={[styles.row, { gap: 4 }]}>
            <Toggle label="Titles" value={labels} onChange={setLabels} theme={theme} />
            <Toggle label="Empty lines" value={empty} onChange={setEmpty} theme={theme} />
            <Toggle label="Finished releases" value={done} onChange={setDone} theme={theme} />
          </View>
        </View>
      ) : null}
      {banded && shown.length === 0 ? <Text style={styles.muted}>{group ? `No space has lines in ${group}.` : "No space is connected yet."}</Text> : null}
      {shown.map(band)}
      {tab === "map" && anyStation ? <MetroLegend theme={theme} /> : null}
      {activityFor ? (
        <ActivitySheet
          space={activityFor.space}
          project={activityFor.project}
          navigation={navigation}
          theme={theme}
          styles={styles}
          onClose={() => setActivityFor(undefined)}
        />
      ) : null}
    </ScrollView>
  );
}

function LinesList({ map, space, styles, theme }: { map: MetroMap; space: string; styles: Styles; theme: Theme }) {
  const show = useShow();
  return (
    <View style={{ gap: 4 }}>
      <Text style={styles.muted}>{map.columns.map((c) => c.title).join(" ┆ ")}</Text>
      {map.lines.map((line) => (
        <Pressable key={line.project} accessibilityRole="button" accessibilityLabel={lineSpoken(map, line.row)} onPress={() => show.line(space, line.project)} style={[styles.row, { paddingVertical: 8 }]}>
          <View style={{ width: 112 }}>
            <LineBadge project={line.project} color={line.color} theme={theme} size="small" />
          </View>
          <Text style={[styles.text, { flex: 1 }]} numberOfLines={1}>
            {glyphStrip(map, line.row)}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

/** A line of the list for a screen reader: its marks in words, release by release. */
function lineSpoken(map: MetroMap, row: number): string {
  const releases = map.columns.flatMap((column, i) => {
    const glyphs = map.stations.filter((s) => s.row === row && s.column === i).flatMap((s) => s.tasks.map((t) => t.glyph));
    return glyphs.length ? [`${column.title}: ${stationStatus(glyphs)}`] : [];
  });
  return [`Line ${map.lines[row]?.project}`, ...(releases.length ? releases : ["no tasks"])].join(", ");
}

function FeatureCards({ map, styles }: { map: MetroMap; styles: Styles }) {
  const show = useShow();
  return (
    <View style={{ gap: 8 }}>
      {map.interchanges.length === 0 ? <Text style={styles.muted}>No features with tasks yet.</Text> : null}
      {map.interchanges.map((ic) => {
        const stations = map.stations.filter((s) => s.column === ic.column && s.feature === ic.feature);
        const all = stations.flatMap((s) => s.tasks);
        return (
          <Pressable
            key={ic.key}
            accessibilityRole="button"
            accessibilityLabel={[
              `Feature ${ic.title}`,
              map.columns[ic.column]?.title,
              `${all.filter((t) => t.glyph === "done").length} of ${all.length} done`,
              ic.branch,
              ...stations.map((s) => `${map.lines[s.row]?.project}: ${stationStatus(s.tasks.map((t) => t.glyph))}`),
            ].filter(Boolean).join(", ")}
            onPress={() => show.feature(ic.feature, ic.title)}
            style={styles.card}
          >
            <Text style={styles.heading}>{ic.title}</Text>
            <Text style={styles.muted}>{`${map.columns[ic.column]?.title} · ${all.filter((t) => t.glyph === "done").length}/${all.length}${ic.branch ? ` · ${ic.branch}` : ""}`}</Text>
            <Text style={styles.text}>{stations.map((s) => `${map.lines[s.row]?.project} ${GLYPH_CHAR[s.glyph]}`).join("  ")}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Drafts waiting for triage, as chips under the map. */
function Depot({ map, theme, styles }: { map: MetroMap; theme: Theme; styles: Styles }) {
  const show = useShow();
  if (!map.depot.length) return null;
  const list = map.depot.map((d) => ({ id: d.id, title: d.title }));
  return (
    <Section title={`Depot · Inbox ${map.depot.length}`} styles={styles}>
      <View style={[styles.row, { flexWrap: "wrap" }]}>
        {map.depot.slice(0, 12).map((d) => (
          <Chip key={d.id} label={d.title} active={show.shows({ kind: "task", task: d.id })} onPress={() => show.task(d.id, { title: d.title, list })} styles={styles} />
        ))}
        {map.depot.length > 12 ? <Text style={{ color: theme.colors.foregroundMuted }}>{`+${map.depot.length - 12}`}</Text> : null}
      </View>
    </Section>
  );
}

type Choices = { key: string; name: string }[] | undefined;

function LiveTab({ space, spaces, theme, styles, navigation, only, onOnly, more: extents, onMore }: { space: string; spaces: Choices; theme: Theme; styles: Styles; navigation: PluginScreenProps["navigation"]; only: string; onOnly: (space: string) => void; more: Extents; onMore: (list: string, extent: number) => void }) {
  const show = useShow();
  const read = useRpc(uiLiveRpc);
  // All spaces: one board across them (needs you most urgent first), narrowed to one by the filter.
  const asked = space || only;
  // The whole lists, not God Mode's excerpts of ten, and past their limit what "Show more" asked for.
  // Not part of the key: the lists stay on screen while more are read.
  const wanted = useRef<LiveExtents>({});
  wanted.current = Object.fromEntries(Object.entries(extents).flatMap(([list, n]) => (list.startsWith("live.") ? [[list.slice("live.".length), n]] : [])));
  const query = useQuery({ queryKey: ["dashboard", "overview", asked, "board"], queryFn: () => read({ space: asked || undefined, more: wanted.current }), refetchInterval: REFRESH_MS });
  const showMore = (list: keyof LiveExtents, shown: number) => {
    const extent = Math.min(EXTENT_MAX, shown + LIVE_LIMIT);
    wanted.current = { ...wanted.current, [list]: extent };
    onMore(`live.${list}`, extent);
    void query.refetch();
  };
  // Lists and counts come from a successful answer only; a stale one is shown as of its time.
  const state = liveState(query, useReachable());
  const data = state.data;
  const stale = state.phase === "stale" ? syncedAt(new Date(state.at).toISOString()) : "";
  // The same query as the Sync control's (client/sync.tsx).
  const listSpaces = useRpc(spacesListRpc);
  const sync = useQuery({ queryKey: ["dashboard", "spaces"], queryFn: () => listSpaces({}), refetchInterval: REFRESH_MS });
  const problems = syncProblems(sync.data?.spaces ?? [], asked, syncedAt);
  const marked = (key: string) => problems.get(key)?.mark ?? "";
  const markOf = (task: string) => marked(spaceOfId(task));
  const tag = (task: string) => (spaces ? spaceOfId(task) : undefined);
  // Previous and next in the inspector walk the board: needs you, then working, then review.
  const board = [
    ...(data?.needs_you ?? []).filter((n) => n.task).map((n) => ({ id: n.task, title: n.title })),
    ...(data?.queue ?? []).map((n) => ({ id: n.task, title: n.title })),
    ...(data?.running ?? []).map((r) => ({ id: r.task, title: r.title })),
    ...(data?.review ?? []).map((r) => ({ id: r.task, title: r.title })),
    ...(data?.abandoned ?? []).map((n) => ({ id: n.task, title: n.title })),
  ];
  const list = board.filter((t, i) => board.findIndex((o) => o.id === t.id) === i);
  const shows = (task: string) => show.shows({ kind: "task", task });
  const openTask = (task: string, title: string) => show.task(task, { title, list });
  // `listed`: the rows of the whole list on screen, which the queue's groups share.
  const more = (list: keyof LiveExtents, listed: number, shown: number, total: number | undefined) =>
    total !== undefined && total > shown ? (
      <Button label={`Show more (${total - shown} left)`} ghost disabled={query.isFetching} onPress={() => showMore(list, listed)} styles={styles} />
    ) : null;
  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingTop: 12 }]}>
      {spaces ? <SpaceFilter spaces={spaces} value={only} onChange={onOnly} styles={styles} /> : null}
      {state.phase === "initial" ? <Text style={styles.muted}>Reading…</Text> : null}
      {state.phase === "failed" ? <Text style={styles.error}>{`Could not read: ${state.reason}`}</Text> : null}
      {stale ? <Text style={styles.error} accessibilityLiveRegion="polite">{`Not current: showing what was read at ${stale}. ${state.reason}`}</Text> : null}
      {state.phase === "failed" || stale ? (
        <View style={styles.row}>
          <Button label="Try again" ghost onPress={() => void query.refetch()} styles={styles} />
        </View>
      ) : null}
      {[...problems].map(([key, problem]) => (
        <Text key={key} style={problem.failed ? styles.error : styles.muted}>
          {problem.text}
        </Text>
      ))}
      {/* What waits for the person comes first (04-ux.md, Live). */}
      <Section title={`Needs you · ${data?.counts.needs_you ?? "–"}`} styles={styles}>
        {data && !data.needs_you.length ? <Text style={styles.muted}>{stale ? `Nothing waited for you at ${stale}.` : "Nothing waits for you."}</Text> : null}
        {data?.needs_you.map((n, i, all) => (
          <View key={`${n.kind}:${n.task || n.space}`} style={{ gap: 4 }}>
            {/* Holds whose agent is gone are one group, in the kinds' order (server/gone.ts). */}
            {n.kind === "gone" && all[i - 1]?.kind !== "gone" ? <Text style={styles.muted}>Agent gone</Text> : null}
            <NeedsRow
              item={n}
              // A sync item says the problem itself.
              mark={n.kind === "sync" ? "" : marked(n.space)}
              spaces={Boolean(spaces)}
              active={Boolean(n.task) && shows(n.task)}
              onOpen={n.task ? () => openTask(n.task, n.title) : undefined}
              onOpenCard={openTask}
              navigation={navigation}
              theme={theme}
              styles={styles}
            />
          </View>
        ))}
        {more("needs_you", data?.needs_you.length ?? 0, data?.needs_you.length ?? 0, data?.counts.needs_you)}
      </Section>
      <Section title={`Working · ${data?.counts.running ?? "–"}`} styles={styles}>
        {data?.running.map((r) => (
          <View key={r.task} style={styles.row}>
            <View style={{ flex: 1 }}>
              <ItemRow
                glyph={workingMark(r).glyph}
                space={tag(r.task)}
                title={r.title}
                note={[STATE_WORDS[r.state] ?? r.activity, workingMark(r).here ? "this Mac" : r.host, ago(r.since), markOf(r.task)].filter(Boolean).join(" · ")}
                active={shows(r.task)}
                onPress={() => openTask(r.task, r.title)}
                theme={theme}
                styles={styles}
              />
            </View>
            {r.chat_id && navigation ? <Button label="Open chat" ghost onPress={() => navigation.openAgent({ agentId: r.chat_id })} styles={styles} /> : null}
          </View>
        ))}
        {more("running", data?.running.length ?? 0, data?.running.length ?? 0, data?.counts.running)}
      </Section>
      {/* One section for review and acceptance: a card is listed once (04-ux.md, Live). */}
      <ReviewSection
        key={`review:${asked}`}
        space={asked}
        inReview={data?.review ?? []}
        total={data?.counts.review}
        onMore={() => showMore("review", data?.review.length ?? 0)}
        listedAbove={new Set([...(data?.needs_you ?? []), ...(data?.abandoned ?? [])].flatMap((n) => (n.task ? [n.task] : [])))}
        tag={tag}
        mark={markOf}
        asOf={stale}
        shows={shows}
        onOpen={openTask}
        ago={ago}
        styles={styles}
        theme={theme}
      />
      <View style={styles.row}>
        <StartNextButton space={asked} styles={styles} theme={theme} />
      </View>
      {/* What others do next, what could start, the queue and the autopilot: one folded row each, with its status. */}
      <FoldSection
        title="Waiting on others"
        summary={data ? QUEUES.map(({ title, count }) => `${title} ${data.counts[count] ?? 0}`).join(" · ") : state.phase === "initial" ? "reading…" : "not read"}
        styles={styles}
      >
        {QUEUES.map(({ title, count, of }) => {
          const total = data?.counts[count] ?? 0;
          if (!total) return null;
          const items = data!.queue.filter((n) => (of as readonly string[]).includes(n.by));
          return (
            <Section key={count} title={`${title} · ${total}`} styles={styles}>
              {items.map((n) => (
                <NeedsRow
                  key={`${n.kind}:${n.task}`}
                  item={n}
                  mark={marked(n.space)}
                  who={n.who}
                  spaces={Boolean(spaces)}
                  active={shows(n.task)}
                  onOpen={() => openTask(n.task, n.title)}
                  onOpenCard={openTask}
                  navigation={navigation}
                  theme={theme}
                  styles={styles}
                />
              ))}
              {more("queue", data!.queue.length, items.length, total)}
            </Section>
          );
        })}
        {data && QUEUES.every(({ count }) => !data.counts[count]) ? <Text style={styles.muted}>{stale ? `Nobody else had a step to take at ${stale}.` : "Nobody else has a step to take."}</Text> : null}
      </FoldSection>
      <AbandonedSection
        key={`abandoned:${asked ?? ""}`}
        items={data?.abandoned ?? []}
        total={data?.counts.abandoned ?? 0}
        more={more("abandoned", data?.abandoned.length ?? 0, data?.abandoned.length ?? 0, data?.counts.abandoned)}
        spaces={Boolean(spaces)}
        onOpen={openTask}
        navigation={navigation}
        theme={theme}
        styles={styles}
      />
      <StartCandidatesSection space={asked} styles={styles} theme={theme} />
      <ManagedQueueSection key={`queue:${asked}`} space={asked} styles={styles} theme={theme} />
      <AutopilotSection styles={styles} theme={theme} />
      {/* History last. */}
      <EventsSection space={asked} spaces={Boolean(spaces)} theme={theme} styles={styles} navigation={navigation} />
      <RecapSection space={asked} spaces={Boolean(spaces)} theme={theme} styles={styles} />
      <SpaceActivityFold space={asked} navigation={navigation} theme={theme} styles={styles} />
    </ScrollView>
  );
}

/** What others do next, apart from what waits for the person (04-ux.md, Live). */
const QUEUES = [
  { title: "Waiting on QA", count: "qa", of: ["QA"] },
  { title: "CI and deploy", count: "ci", of: ["CI", "deploy"] },
  { title: "Agent work", count: "agent", of: ["agent"] },
] as const satisfies readonly { title: string; count: "qa" | "ci" | "agent"; of: readonly string[] }[];

/** How the Working list names a run's state (shared/overview.ts WAIT_STATES). */
const STATE_WORDS: Record<string, string> = {
  launching: "launching",
  working: "working",
  subagent_working: "a sub-agent at work",
  waiting_for_ci: "waiting for CI",
  waiting_for_review: "waiting for review",
  needs_user_question: "asks you a question",
  approval: "waits for your approval",
  answer: "waits for your reply",
  blocked: "blocked: needs you",
  failed: "failed",
  stopped: "stopped",
  subagent_open: "a sub-agent still open",
  record_lost: "no record",
  checkout: "checkout ended",
  elsewhere: "on another machine",
};

/**
 * One thing waiting for the person, with what can be done about it in place: open the agent's chat,
 * and for an agent that finished its turn while the task is in progress, answer it right here.
 */
function NeedsRow({ item, who, mark, spaces, active, onOpen, onOpenCard, navigation, theme, styles }: {
  item: NeedsItem;
  /** A queued card's responsible; left out for the person's own. */
  who?: string;
  /** Its space's sync trouble, when it has one. */
  mark?: string;
  spaces: boolean;
  active: boolean;
  onOpen?: () => void;
  /** Opens one of the item's cards: a merge list or a group names several. */
  onOpenCard?: (task: string, title: string) => void;
  navigation: PluginScreenProps["navigation"];
  theme: Theme;
  styles: Styles;
}) {
  const [replying, setReplying] = useState(false);
  const answer = useReply(item.task, () => setReplying(false));
  return (
    <View style={{ gap: 4 }}>
      <View style={styles.row}>
        <View style={{ flex: 1 }}>
          {/* A space's sync failure has no task to open: Settings → Paseo Dash shows it. */}
          <ItemRow
            glyph={NEEDS_GLYPH[item.kind]}
            space={spaces ? item.space : undefined}
            title={item.title}
            note={[who, needLabel(item), ago(item.since), mark, item.why].filter(Boolean).join(" · ")}
            wholeNote={repeatsRow(item)}
            active={active}
            onPress={onOpen}
            theme={theme}
            styles={styles}
          />
        </View>
        {item.kind === "answer" && item.chat_id ? <Button label="Reply" ghost onPress={() => setReplying(!replying)} styles={styles} /> : null}
        {item.chat_id && navigation ? (
          <Button
            // The row's chat is a sub-agent's when it is not the stopped run's own.
            label={item.chat && item.chat.id !== item.chat_id ? "Open sub-agent" : "Open chat"}
            ghost
            onPress={() => navigation.openAgent({ agentId: item.chat_id })}
            styles={styles}
          />
        ) : null}
      </View>
      {item.chat && navigation ? <ChatLinks chat={item.chat} shown={item.chat_id} navigation={navigation} styles={styles} /> : null}
      {item.cards?.length ? <NeedCards item={item} onOpen={(task, title) => onOpenCard?.(task, title)} theme={theme} styles={styles} /> : null}
      {replying ? <ReplyInput answer={answer} title={item.title} theme={theme} styles={styles} /> : null}
    </View>
  );
}

function TasksTab({ space, spaces, theme, styles, query, onQuery, filters, onFilters }: { space: string; spaces: Choices; theme: Theme; styles: Styles; query: string; onQuery: (query: string) => void; filters: ListFilters; onFilters: (change: Partial<ListFilters>) => void }) {
  const show = useShow();
  const { only, mine, label } = filters;
  // Unpicked: the server's default, open tasks, or every status while searching.
  const status = filters.status || undefined;
  const asked = space || only;
  const keys = spaces?.map((s) => s.key) ?? [];
  const own = useSpaceOptions(space).data?.labels;
  const every = useOptionsOf(keys).of;
  // A row's labels in its own space's colors.
  const paletteOf = (id: string) => (space ? own : every.get(spaceOfId(id))?.labels);
  const [words, setWords] = useState(query.trim());
  // Ask once typing pauses, not on every key.
  useEffect(() => {
    const timer = setTimeout(() => setWords(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);
  // What the server applies when no chip is picked: a query with a letter or digit searches every
  // status (parseQuery, server/search/core.ts). Tapping the picked chip again unpicks it.
  const shownStatus = status ?? (/[\p{L}\p{N}]/u.test(words) ? "all" : "open");
  const read = useRpc(tasksListRpc);
  // A page at a time, in the server's order (sortTasks); "Show more" asks for the next one.
  const list = useInfiniteQuery({
    queryKey: ["dashboard", "tasks", asked, status, words, mine, label],
    queryFn: ({ pageParam }) =>
      read({ space: asked || undefined, status, query: words || undefined, mine: mine || undefined, label: label || undefined, limit: PAGE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const seen = pages.reduce((n, page) => n + page.tasks.length, 0);
      return last.tasks.length === PAGE && seen < last.total ? seen : undefined;
    },
    refetchInterval: REFRESH_MS,
  });
  const pages = list.data?.pages ?? [];
  const tasks = pages.flatMap((page) => page.tasks).filter((t, i, all) => all.findIndex((o) => o.id === t.id) === i);
  const total = pages[0]?.total ?? 0;
  const error = pages.find((page) => page.error)?.error;
  const listed = tasks.map((t) => ({ id: t.id, title: t.title }));
  // Sorted by section: only the last one listed may go on past what is shown, so its order is not known.
  const open = list.hasNextPage ? tasks.at(-1)?.section : undefined;
  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingTop: 12 }]}>
      <View style={styles.row}>
        <StartNextButton space={asked} selection={{ status, shownStatus: status ?? (/[\p{L}\p{N}]/u.test(query) ? "all" : "open"), mine, label, query }} styles={styles} theme={theme} />
      </View>
      <View style={[styles.row, { flexWrap: "wrap" }]}>
        {TASK_FILTERS.map((f) => (
          <Chip key={f} label={f.replace("_", " ")} active={f === shownStatus} onPress={() => onFilters({ status: f === status ? "" : f })} styles={styles} />
        ))}
      </View>
      {spaces ? <SpaceFilter spaces={spaces} value={only} onChange={(only) => onFilters({ only })} styles={styles} /> : null}
      <TaskFilters space={asked} spaces={keys} mine={mine} onMine={(mine) => onFilters({ mine })} label={label} onLabel={(label) => onFilters({ label })} styles={styles} />
      <TextInput
        value={query}
        onChangeText={onQuery}
        placeholder="Filter the list: words, an id, a label, a PR link or branch"
        placeholderTextColor={theme.colors.foregroundMuted}
        accessibilityLabel="Search tasks"
        style={[styles.text, { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, padding: 8 }]}
      />
      {list.isError ? <Text style={styles.error}>{`Could not read: ${String(list.error)}`}</Text> : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Text style={styles.muted}>{list.data ? `${tasks.length} of ${total}` : "Loading…"}</Text>
      {pages[0]?.searched_for ? <Text style={styles.muted}>{`Nothing matched as typed; showing «${pages[0].searched_for}», the other keyboard layout.`}</Text> : null}
      {pages[0]?.partial ? <Text style={styles.muted}>No task has every word; these have some of them.</Text> : null}
      {tasks.map((t, i) => (
        <View key={t.id} style={{ gap: 4 }}>
          {/* A search lists title matches first, so a section may show again further down. */}
          {t.section !== tasks[i - 1]?.section ? <Text accessibilityRole="header" style={[styles.heading, { marginTop: i ? 8 : 0 }]}>{SECTION_TITLE[t.section] ?? t.section}</Text> : null}
          <View style={[styles.row, { alignItems: "center" }]}>
          <View style={{ flex: 1 }}>
          <ItemRow
            glyph={t.glyph}
            space={spaces ? spaceOfId(t.id) : undefined}
            title={t.title}
            note={[t.id, t.priority, t.release, t.project, t.assignee, t.activity, t.section === "blocked" && t.blocked_by ? `⊘ waits for ${t.blocked_by}` : ""].filter(Boolean).join(" · ")}
            quote={t.matched_in && t.matched_in !== "title" && t.matched_in !== "id" ? `${t.matched_in.replace("_", " ")}: «${t.quote}»` : undefined}
            labels={withColors(t.labels ?? [], paletteOf(t.id))}
            active={show.shows({ kind: "task", task: t.id })}
            onPress={() => show.task(t.id, { title: t.title, list: listed })}
            theme={theme}
            styles={styles}
          />
          </View>
          {/* A move is among all tasks of the priority: offered only while the list shows them all, in their order. */}
          {RANKED.has(t.section) && t.section !== open && !words && !mine && !label ? <RankButtons task={t.id} styles={styles} compact /> : null}
          </View>
        </View>
      ))}
      {list.hasNextPage ? (
        <Button label={list.isFetchingNextPage ? "Loading…" : `Show more (${total - tasks.length} left)`} ghost disabled={list.isFetchingNextPage} onPress={() => void list.fetchNextPage()} styles={styles} />
      ) : null}
    </ScrollView>
  );
}

/** Sections whose tasks a person orders by hand (D21). */
const RANKED = new Set(["ready", "blocked", "draft"]);

/** Tasks per page of the Tasks tab (the server answers at most 50). */
const PAGE = 50;

/** The sections of a task list (server/api/view.ts, TASK_SECTIONS) as the Tasks tab heads them. */
const SECTION_TITLE: Record<string, string> = {
  running: "Running",
  review: "Review",
  ready: "Ready to start",
  blocked: "Blocked",
  draft: "Drafts",
  done: "Done",
  canceled: "Canceled",
};

/** Drafts to triage (04-ux.md, Triage the inbox): accept with a project, merge into a task, reject. */
function InboxTab({ space, spaces, theme, styles, onImport, query, onQuery, filters, onFilters }: { space: string; spaces: Choices; theme: Theme; styles: Styles; onImport: () => void; query: string; onQuery: (query: string) => void; filters: ListFilters; onFilters: (change: Partial<ListFilters>) => void }) {
  const show = useShow();
  const read = useRpc(inboxListRpc);
  const { only, mine, label } = filters;
  const asked = space || only;
  const keys = spaces?.map((s) => s.key) ?? [];
  const own = useSpaceOptions(space).data?.labels;
  const every = useOptionsOf(keys).of;
  const paletteOf = (id: string) => (space ? own : every.get(spaceOfId(id))?.labels);
  const [words, setWords] = useState(query.trim());
  useEffect(() => {
    const timer = setTimeout(() => setWords(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);
  // A page at a time, as the Tasks tab reads.
  const list = useInfiniteQuery({
    queryKey: ["dashboard", "inbox", asked, mine, label, words],
    queryFn: ({ pageParam }) => read({ space: asked || undefined, mine: mine || undefined, label: label || undefined, query: words || undefined, limit: PAGE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const seen = pages.reduce((n, page) => n + page.items.length, 0);
      return last.items.length === PAGE && seen < last.total ? seen : undefined;
    },
    refetchInterval: REFRESH_MS,
  });
  const pages = list.data?.pages ?? [];
  const first = pages[0];
  const items = pages.flatMap((page) => page.items).filter((item, i, all) => all.findIndex((o) => o.id === item.id) === i);
  const total = first?.total ?? 0;
  const error = pages.find((page) => page.error)?.error;
  const filtered = mine || Boolean(label) || Boolean(only) || /[\p{L}\p{N}]/u.test(words);
  const [dialog, setDialog] = useState<{ kind: "accept" | "merge" | "reject"; id: string; title: string } | undefined>();
  const close = () => setDialog(undefined);
  const [issues, setIssues] = useState(false);
  const drafts = items.map((item) => ({ id: item.id, title: item.title }));
  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingTop: 12 }]}>
      <View style={[styles.row, { flexWrap: "wrap" }]}>
        <Button label="Import from Laconote…" ghost onPress={onImport} styles={styles} />
        <Button label="Import from GitHub/GitLab…" ghost onPress={() => setIssues(true)} styles={styles} />
      </View>
      {issues ? <IssueImport space={space} spaces={spaces ?? []} open onClose={() => setIssues(false)} styles={styles} theme={theme} /> : null}
      {spaces ? <SpaceFilter spaces={spaces} value={only} onChange={(only) => onFilters({ only })} styles={styles} /> : null}
      <TaskFilters space={asked} spaces={keys} mine={mine} onMine={(mine) => onFilters({ mine })} label={label} onLabel={(label) => onFilters({ label })} styles={styles} />
      <TextInput
        value={query}
        onChangeText={onQuery}
        placeholder="Filter the drafts: words or an id"
        placeholderTextColor={theme.colors.foregroundMuted}
        accessibilityLabel="Filter the drafts"
        style={[styles.text, { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, padding: 8 }]}
      />
      {list.isError ? <Text style={styles.error}>{`Could not read: ${String(list.error)}`}</Text> : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {first?.searched_for ? <Text style={styles.muted}>{`Nothing matched as typed; showing «${first.searched_for}», the other keyboard layout.`}</Text> : null}
      {first?.partial ? <Text style={styles.muted}>No draft has every word; these have some of them.</Text> : null}
      {first && total === 0 && !error ? <Text style={styles.muted}>{filtered ? "No drafts match these filters." : "The inbox is empty."}</Text> : null}
      {total > items.length ? <Text style={styles.muted}>{`Showing ${items.length} of ${total}.`}</Text> : null}
      {items.map((item) => (
        <View key={item.id} style={[styles.card, show.shows({ kind: "task", task: item.id }) ? styles.chipActive : null]}>
          <Pressable accessibilityRole="button" accessibilityLabel={[`Open draft ${item.title}`, spaces ? `space ${spaceOfId(item.id)}` : "", item.id, item.project || "no project yet", item.assignee, item.meeting_title, ...item.labels.map((l) => `label ${l}`)].filter(Boolean).join(", ")} onPress={() => show.task(item.id, { title: item.title, list: drafts })} style={{ gap: 4 }}>
            <View style={styles.row}>
              <Mark glyph="todo" theme={theme} />
              {spaces ? <SpaceTag space={spaceOfId(item.id)} theme={theme} /> : null}
              <Text style={[styles.text, { flex: 1 }]}>{item.title}</Text>
            </View>
            <Text style={styles.muted}>{[item.id, item.project || "no project yet", item.assignee, item.meeting_title].filter(Boolean).join(" · ")}</Text>
            <LabelChips labels={withColors(item.labels, paletteOf(item.id))} theme={theme} small />
          </Pressable>
          <View style={[styles.row, { flexWrap: "wrap" }]}>
            <Button label="Accept…" onPress={() => setDialog({ kind: "accept", ...item })} styles={styles} />
            <Button label="Merge into…" ghost onPress={() => setDialog({ kind: "merge", ...item })} styles={styles} />
            <Button label="Reject…" ghost onPress={() => setDialog({ kind: "reject", ...item })} styles={styles} />
          </View>
        </View>
      ))}
      {list.hasNextPage ? (
        <Button label={list.isFetchingNextPage ? "Loading…" : `Show more (${total - items.length} left)`} ghost disabled={list.isFetchingNextPage} onPress={() => void list.fetchNextPage()} styles={styles} />
      ) : null}
      {dialog?.kind === "accept" ? <TaskFormFor task={dialog.id} accept onClose={close} styles={styles} theme={theme} /> : null}
      {/* A draft merges into a task of its own space. */}
      {dialog?.kind === "merge" ? <MergeDialog space={space || spaceOfId(dialog.id)} task={dialog.id} title={dialog.title} open onClose={close} styles={styles} theme={theme} /> : null}
      {dialog?.kind === "reject" ? (
        <StatusDialog task={dialog.id} title={dialog.title} to="canceled" label="Reject draft" note="The draft is canceled; its file stays in the plan." open onClose={close} styles={styles} />
      ) : null}
      <Button label="Refresh" ghost onPress={() => void list.refetch()} styles={styles} />
    </ScrollView>
  );
}

/** All spaces: each repository has its own ROADMAP.md, so the tab lists the spaces, each opening its own. */
function SpacesRoadmaps({ spaces, onSpace, theme, styles }: { spaces: { key: string; name: string }[]; onSpace: (space: string) => void; theme: Theme; styles: Styles }) {
  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingTop: 12 }]}>
      <Text style={styles.muted}>Each space keeps its own roadmap in its plan repository.</Text>
      {spaces.map((s) => (
        <ItemRow key={s.key} space={s.key} title={s.name} note="ROADMAP.md" onPress={() => onSpace(s.key)} theme={theme} styles={styles} />
      ))}
    </ScrollView>
  );
}

/**
 * The space's ROADMAP.md as the plan repository carries it (04-ux.md, For people without Paseo), in
 * the host's Markdown, which renders its Mermaid diagrams. The file's diagram colors are for GitHub's
 * light page; on a dark theme the same states are shown with dark fills, here only, not in the file.
 */
function RoadmapTab({ space, styles, theme }: { space: string; styles: Styles; theme: Theme }) {
  const read = useRpc(uiRoadmapRpc);
  const roadmap = useQuery({ queryKey: ["dashboard", "roadmap", space], queryFn: () => read({ space }), refetchInterval: REFRESH_MS });
  const dark = isDark(theme.colors.surface0);
  const text = useMemo(() => (roadmap.data?.text ? forTheme(roadmap.data.text.replace(/^<!--[^\n]*-->\n+/, ""), dark) : ""), [roadmap.data?.text, dark]);
  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingTop: 12 }]}>
      {roadmap.isPending ? <Text style={styles.muted}>Loading…</Text> : null}
      {roadmap.isError ? <Text style={styles.error}>{`Could not read the roadmap: ${String(roadmap.error)}`}</Text> : null}
      {roadmap.data?.error ? <Text style={styles.error}>{roadmap.data.error}</Text> : null}
      {text ? <Markdown>{text}</Markdown> : null}
    </ScrollView>
  );
}
