import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { type Decision, decisionsReadRpc, decisionSubject, primaryAction } from "../shared/decisions.ts";
import { ownerQueueSeenRpc, QUEUE_POLL_MS, type QueueItem } from "../shared/owner-queue.ts";
import { spacesListRpc } from "../shared/spaces.ts";
import type { SpaceTab } from "../shared/nav-groups.ts";
import { useReachable } from "./changes.ts";
import { Button, FoldSection, ItemRow, Mark, REFRESH_MS, Section, SpaceTag, type Styles, useStyles } from "./common.tsx";
import { SpaceFilter } from "./labels.tsx";
import { liveState, syncedAt, syncProblems } from "./live-state.ts";
import { useQueue } from "./managed-queue.tsx";
import { openSettings, useShow } from "./nav.ts";
import { ago, ChatLinks, NEEDS_GLYPH, needLabel, ReplyInput, useReply } from "./needs.tsx";
import { refreshOwnerQueueBells } from "./owner-queue.tsx";
import type { Sibling } from "./peek.ts";
import { useAutopilot } from "./queue.tsx";
import { NeedCards } from "./reconcile.tsx";

/**
 * The grouped navigation's Decisions view (shared/decisions.ts): one card per thing that waits for the
 * owner, with who acts, why, since when, one button and the evidence behind it. What QA, CI, a deploy
 * and agents do next is below, apart. Text from the plan and the owner's queue file is shown as text;
 * a command is copied on a press, never run.
 */

type Theme = PluginScreenProps["theme"];
type Choices = { key: string; name: string }[] | undefined;
type Navigation = PluginScreenProps["navigation"];

/** Replies sent from this view, by what the decision is about, per host: kept across a tab switch. */
const sentBy = new WeakMap<QueryClient, Map<string, number>>();

/** "3h" for an ISO time, else the writer's own words; "" for none. */
const since = (at: string) => (at ? ago(at) || at : "");

function freshness(d: Decision): string {
  if (d.need) return d.need.since ? `waiting ${ago(d.need.since)}` : "start time unknown";
  const at = d.queue[0]?.ready_at ?? "";
  return at ? `ready ${since(at)}` : "start time unknown";
}

function Command({ item, theme, styles, copy }: { item: QueueItem; theme: Theme; styles: Styles; copy?: () => void }) {
  return (
    <View style={{ gap: 4 }}>
      <Text selectable style={{ color: theme.colors.foreground, fontFamily: "monospace", fontSize: 12, backgroundColor: theme.colors.surface2, padding: 6, borderRadius: 6 }}>
        {item.command}
      </Text>
      {copy ? (
        <View style={styles.row}>
          <Button label="Copy command" accessibilityLabel={`Copy the command of ${item.title}`} ghost onPress={copy} styles={styles} />
        </View>
      ) : null}
    </View>
  );
}

function DecisionCard({ decision: d, siblings, spaces, navigation, theme, styles, sent, onSent, onViewed, viewing }: {
  decision: Decision;
  /** The tasks of the listed decisions, for previous and next on the task opened. */
  siblings: Sibling[];
  spaces: boolean;
  navigation: Navigation;
  theme: Theme;
  styles: Styles;
  /** When a reply was sent from here about this, ms. */
  sent: number | undefined;
  onSent: () => void;
  onViewed: (items: QueueItem[]) => void;
  viewing: boolean;
}) {
  const show = useShow();
  const toast = useToast();
  const [evidence, setEvidence] = useState(false);
  const [replying, setReplying] = useState(false);
  const answer = useReply(d.task, () => {
    setReplying(false);
    onSent();
  });
  const need = d.need;
  const first = d.queue[0];
  const title = need?.title ?? first?.title ?? d.task;
  const known = Boolean(d.task && d.space);
  const openTask = () => show.task(d.task, { title, list: siblings });
  const copy = (command: string) => {
    copyText(command).then(
      () => toast.show("Copied. Nothing was run.", { variant: "success" }),
      () => toast.error("Could not copy the command"),
    );
  };
  const action = primaryAction(d, Boolean(navigation));
  const unseen = d.queue.filter((item) => !item.seen);
  const commandItem = d.queue.find((item) => item.command);
  const press = () => {
    if (action.kind === "chat") navigation?.openAgent({ agentId: action.agent });
    else if (action.kind === "reply") setReplying(!replying);
    else if (action.kind === "task") openTask();
    else if (action.kind === "settings") openSettings();
    else if (action.kind === "copy") copy(action.command);
    else if (action.kind === "viewed") onViewed(unseen);
  };
  const kind = need ? needLabel(need) : "from your queue file";
  return (
    <View style={[styles.card, { gap: 6 }]}>
      <Pressable accessibilityRole={known ? "button" : "text"} accessibilityLabel={title} onPress={known ? openTask : undefined} style={styles.row}>
        <Mark glyph={need ? NEEDS_GLYPH[need.kind] : "needs_you"} theme={theme} />
        {spaces && d.space ? <SpaceTag space={d.space} theme={theme} /> : null}
        <Text style={[styles.heading, { flex: 1 }]}>{title}</Text>
      </Pressable>
      <Text style={styles.muted}>{["You", kind, freshness(d), d.task, d.queue.length ? (unseen.length ? "not viewed" : "viewed") : ""].filter(Boolean).join(" · ")}</Text>
      {need || first?.why ? <Text style={styles.text}>{need?.why ?? first?.why}</Text> : null}
      {action.kind === "copy" && commandItem ? <Command item={commandItem} theme={theme} styles={styles} /> : null}
      {sent ? <Text style={styles.muted}>{`Reply sent ${syncedAt(new Date(sent).toISOString())}. It stays here until the agent moves on.`}</Text> : null}
      <View style={[styles.row, { flexWrap: "wrap" }]}>
        {action.kind !== "none" ? <Button label={action.label} accessibilityLabel={`${action.label}: ${title}`} disabled={action.kind === "viewed" && viewing} onPress={press} styles={styles} /> : null}
        <Button label={evidence ? "Hide evidence" : "Evidence"} accessibilityLabel={`${evidence ? "Hide" : "Show"} the evidence: ${title}`} ghost={action.kind !== "none"} onPress={() => setEvidence(!evidence)} styles={styles} />
        {unseen.length && action.kind !== "viewed" ? <Button label="Mark viewed" accessibilityLabel={`Mark viewed: ${title}`} ghost disabled={viewing} onPress={() => onViewed(unseen)} styles={styles} /> : null}
      </View>
      {replying ? <ReplyInput answer={answer} title={title} theme={theme} styles={styles} /> : null}
      {evidence ? (
        <View style={{ gap: 6 }}>
          {need?.next ? <Text style={styles.text}>{`Next: ${need.next}`}</Text> : null}
          {need?.cards?.length ? <NeedCards item={need} onOpen={(task, cardTitle) => show.task(task, { title: cardTitle })} theme={theme} styles={styles} /> : null}
          {need?.chat && navigation ? <ChatLinks chat={need.chat} shown={action.kind === "chat" ? action.agent : ""} navigation={navigation} styles={styles} /> : null}
          {d.queue.map((item) => (
            <View key={`${item.id}:${item.ready_at}`} style={{ gap: 4 }}>
              <Text style={styles.muted}>{[`Queue item ${item.id}`, item.ready_at ? `ready ${since(item.ready_at)}` : "", item.run ? `run ${item.run}` : "", item.seen ? "viewed" : "not viewed"].filter(Boolean).join(" · ")}</Text>
              <Text style={styles.text}>{item.title}</Text>
              {item.why && item.why !== need?.why ? <Text style={styles.muted}>{item.why}</Text> : null}
              {item.ready_when ? <Text style={styles.muted}>{item.ready_when}</Text> : null}
              {/* Already shown above the buttons, where the primary one copies it. */}
              {item.command && !(action.kind === "copy" && item === commandItem) ? <Command item={item} theme={theme} styles={styles} copy={() => copy(item.command)} /> : null}
            </View>
          ))}
          {need ? <Text style={styles.muted}>Read from the plan and this Mac's runs.</Text> : <Text style={styles.muted}>Read from your queue file; nothing here checks it.</Text>}
          <View style={[styles.row, { flexWrap: "wrap" }]}>
            {known && action.kind !== "task" ? <Button label="Open task" ghost onPress={openTask} styles={styles} /> : null}
            {need?.chat_id && navigation && action.kind !== "chat" ? <Button label="Open chat" ghost onPress={() => navigation.openAgent({ agentId: need.chat_id })} styles={styles} /> : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

/** One entry per task, in the order listed. */
const tasksOnce = (list: Sibling[]) => [...new Map(list.filter((s) => s.id).map((s) => [s.id, s])).values()];

/** What others do next: a section per actor, so none of it reads as the owner's. */
const OTHERS = [
  { by: "QA", title: "Waiting on QA" },
  { by: "CI", title: "CI" },
  { by: "deploy", title: "Deploy" },
  { by: "agent", title: "Agent work" },
] as const;

export function DecisionsView({ only, onOnly, space, spaces, theme, styles, navigation, onView }: {
  /** The all-spaces space filter, kept by the space screen. */
  only: string;
  onOnly: (space: string) => void;
  space: string;
  spaces: Choices;
  theme: Theme;
  styles: ReturnType<typeof useStyles>;
  navigation: Navigation;
  onView: (tab: SpaceTab) => void;
}) {
  const show = useShow();
  const queryClient = useQueryClient();
  const asked = space || only;
  const read = useRpc(decisionsReadRpc);
  // The queue file is read on its own timer and has no change token: asked as often as the bell asks.
  const query = useQuery({ queryKey: ["dashboard", "decisions", asked], queryFn: () => read({ space: asked || undefined }), refetchInterval: QUEUE_POLL_MS });
  const state = liveState(query, useReachable());
  const data = state.data;
  const stale = state.phase === "stale" ? syncedAt(new Date(state.at).toISOString()) : "";
  const listSpaces = useRpc(spacesListRpc);
  const sync = useQuery({ queryKey: ["dashboard", "spaces"], queryFn: () => listSpaces({}), refetchInterval: REFRESH_MS });
  const problems = syncProblems(sync.data?.spaces ?? [], asked, syncedAt);

  const [sent] = useState(() => sentBy.get(queryClient) ?? new Map<string, number>());
  sentBy.set(queryClient, sent);
  const [, setSentCount] = useState(0);
  const mark = useRpc(ownerQueueSeenRpc);
  const viewing = useMutation({
    mutationFn: (items: QueueItem[]) => mark({ items: items.map(({ id, ready_at }) => ({ id, ready_at })) }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["dashboard", "decisions"] });
      void queryClient.invalidateQueries({ queryKey: ["dashboard", "owner-queue"] });
      refreshOwnerQueueBells();
    },
  });

  // Where else something of the owner's is kept: a pointer, not a second copy of it.
  const autopilot = useAutopilot().data;
  const queue = useQueue().data;
  const mine = (key: string) => !data || !asked || key.toLowerCase() === asked.toLowerCase();
  const paused = (autopilot?.flags.filter((f) => f.paused && mine(f.space)).length ?? 0) + (queue?.policies.filter((p) => p.enabled && p.paused && mine(p.space)).length ?? 0);
  const queueOn = queue?.policies.some((p) => p.enabled && mine(p.space));

  const decisions = data?.decisions ?? [];
  const total = data ? decisions.length + data.more : undefined;
  const siblings = tasksOnce(decisions.filter((d) => d.space).map((d) => ({ id: d.task, title: d.need?.title ?? d.queue[0]?.title ?? d.task })));
  const others = tasksOnce((data?.waiting ?? []).map((n) => ({ id: n.task, title: n.title })));
  const viewError = viewing.data && !viewing.data.ok ? viewing.data.error : viewing.isError ? String(viewing.error) : "";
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
      {data?.queue_reason ? <Text style={styles.error}>{`Your queue file: ${data.queue_reason}. Its items are as last read${data.queue_read_at ? ` (${syncedAt(data.queue_read_at)})` : ""}.`}</Text> : null}
      {viewError ? <Text style={styles.error}>{viewError}</Text> : null}
      <Section title={`Waiting for your decision · ${total ?? "–"}`} styles={styles}>
        {data && !stale ? <Text style={styles.muted}>{`Read ${syncedAt(new Date(state.at).toISOString())}. An item leaves when what it waits for changes; viewing it or marking events read does not remove it.`}</Text> : null}
        {data && !decisions.length ? <Text style={styles.muted}>{stale ? `Nothing waited for you at ${stale}.` : "Nothing waits for your decision."}</Text> : null}
        {decisions.map((d) => (
          <DecisionCard
            key={d.key}
            decision={d}
            siblings={siblings}
            spaces={Boolean(spaces)}
            navigation={navigation}
            theme={theme}
            styles={styles}
            sent={sent.get(decisionSubject(d))}
            onSent={() => {
              sent.set(decisionSubject(d), Date.now());
              setSentCount((n) => n + 1);
              void queryClient.invalidateQueries({ queryKey: ["dashboard", "decisions"] });
            }}
            onViewed={(items) => viewing.mutate(items)}
            viewing={viewing.isPending}
          />
        ))}
        {data && data.more > 0 ? <Text style={styles.muted}>{`${data.more} more not listed.`}</Text> : null}
        {data && data.other_spaces > 0 ? <Text style={styles.muted}>{`${data.other_spaces} queue item${data.other_spaces === 1 ? "" : "s"} about other spaces: see all spaces.`}</Text> : null}
      </Section>
      <View style={[styles.row, { flexWrap: "wrap" }]}>
        {data?.inbox ? <Button label={`Inbox drafts to triage · ${data.inbox}`} ghost onPress={() => onView("inbox")} styles={styles} /> : null}
        {data?.review ? <Button label={`In review · ${data.review}`} ghost onPress={() => onView("live")} styles={styles} /> : null}
        {paused ? <Button label={`Paused automatic starts · ${paused}`} ghost onPress={() => onView("execution")} styles={styles} /> : null}
        {queueOn ? <Button label="Managed queue's cases" ghost onPress={() => onView("execution")} styles={styles} /> : null}
      </View>
      {data ? <Text style={styles.heading}>Not your decision</Text> : null}
      {OTHERS.map(({ by, title }) => {
        const items = data?.waiting.filter((n) => n.by === by) ?? [];
        if (!items.length) return null;
        return (
          <FoldSection key={by} title={title} summary={`${items.length} card${items.length === 1 ? "" : "s"}`} styles={styles}>
            {items.map((n) => (
              <ItemRow
                key={`${n.kind}:${n.task}`}
                glyph={NEEDS_GLYPH[n.kind]}
                space={spaces ? n.space : undefined}
                title={n.title}
                note={[n.who, needLabel(n), ago(n.since), n.why].filter(Boolean).join(" · ")}
                onPress={n.task ? () => show.task(n.task, { title: n.title, list: others }) : undefined}
                theme={theme}
                styles={styles}
              />
            ))}
          </FoldSection>
        );
      })}
      {data && !data.waiting.length ? <Text style={styles.muted}>{stale ? `Nobody else had a step to take at ${stale}.` : "Nobody else has a step to take."}</Text> : null}
      {data && data.waiting_counts.qa + data.waiting_counts.ci + data.waiting_counts.agent > data.waiting.length ? <Text style={styles.muted}>{`${data.waiting_counts.qa + data.waiting_counts.ci + data.waiting_counts.agent - data.waiting.length} more not listed.`}</Text> : null}
    </ScrollView>
  );
}
