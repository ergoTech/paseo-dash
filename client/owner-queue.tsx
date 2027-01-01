import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginButtonContentProps, PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { ownerQueueReadRpc, ownerQueueSeenRpc, ownerQueueSettingsRpc, ownerQueueSettingsSetRpc, QUEUE_POLL_MS, type QueueItem, toastPlan } from "../shared/owner-queue.ts";
import { appVisible } from "./changes.ts";

/**
 * The bell: what the owner's queue file holds for the owner (shared/owner-queue.ts). The file is only
 * read; the text in it is shown as text, and a command is copied on a press, never run.
 */

type Read = RpcOutput<typeof ownerQueueReadRpc>;
const KEY = ["dashboard", "owner-queue"] as const;
const BELL_ID = "owner-queue";
const TITLE = "На тобі";

/** The bell's registration per workspace, kept in step with the open workspaces and the badge. */
let refreshBells: (() => void) | undefined;

/** Reads the queue now and brings the bells up to date: after a mark or a new path, not 30 seconds later. */
export function refreshOwnerQueueBells(): void {
  refreshBells?.();
}

export function registerOwnerQueueBell(client: PluginClientContext): () => void {
  const bells = new Map<string, { registration: PluginButtonRegistration; count: number }>();
  let stopped = false;
  let running = false;

  const add = (workspaceId: string, count: number): PluginButtonRegistration =>
    client.addHeaderButton({
      id: BELL_ID,
      workspaceId,
      button: {
        title: count ? `${TITLE}: ${count}` : TITLE,
        // No label with nothing to do: an icon-only bell. A label comes and goes with a new registration.
        ...(count ? { label: String(count) } : {}),
        icon: "Bell",
        behavior: { kind: "popover", Content: OwnerQueuePopover },
      },
    });

  const tick = async () => {
    if (running) return;
    running = true;
    let answer: Read;
    try {
      answer = await client.rpc(ownerQueueReadRpc, {});
    } catch {
      return; // The daemon is unreachable for now; the bells stay as they were.
    } finally {
      running = false;
    }
    if (stopped) return;
    const wanted = new Set(answer.enabled ? answer.workspaces : []);
    for (const [id, bell] of bells) {
      if (!wanted.has(id)) {
        bell.registration.remove();
        bells.delete(id);
      }
    }
    for (const id of wanted) {
      const bell = bells.get(id);
      const count = answer.unseen;
      try {
        if (!bell) {
          bells.set(id, { registration: add(id, count), count });
        } else if (bell.count !== count) {
          if (Boolean(bell.count) !== Boolean(count)) {
            bell.registration.remove();
            bells.set(id, { registration: add(id, count), count });
          } else {
            bell.registration.update({ title: `${TITLE}: ${count}`, label: String(count) });
            bell.count = count;
          }
        }
      } catch {
        // A refused registration is tried again on the next pass.
        bells.delete(id);
      }
    }
  };

  void tick();
  refreshBells = () => void tick();
  const timer = setInterval(() => {
    if (appVisible()) void tick();
  }, QUEUE_POLL_MS);
  return () => {
    stopped = true;
    refreshBells = undefined;
    clearInterval(timer);
    for (const bell of bells.values()) bell.registration.remove();
    bells.clear();
  };
}

/** The queue as the bell and the toast read it. */
export function useOwnerQueue() {
  const read = useRpc(ownerQueueReadRpc);
  return useQuery({ queryKey: KEY, queryFn: () => read({}), refetchInterval: QUEUE_POLL_MS });
}

/**
 * One toast per answer that brings an unseen ready item: "На тобі: N" with the total unseen. The first
 * answer toasts once at most, and only when something is unseen. Mounted by the sidebar row.
 */
const announcedBy = new WeakMap<QueryClient, Set<string>>();

export function useOwnerQueueToast(): void {
  const toast = useToast();
  const queue = useOwnerQueue();
  const queryClient = useQueryClient();
  const at = useRef(0);
  useEffect(() => {
    const data = queue.data;
    if (!data || queue.dataUpdatedAt === at.current) return;
    at.current = queue.dataUpdatedAt;
    if (!data.enabled) {
      announcedBy.delete(queryClient);
      return;
    }
    // Kept per host, not per mounted row: the sidebar row mounting again is not a start.
    const plan = toastPlan(announcedBy.get(queryClient), data.ready);
    announcedBy.set(queryClient, plan.announced);
    if (plan.toast) toast.show(`${TITLE}: ${plan.toast}`, { variant: "warning" });
  }, [queue.data, queue.dataUpdatedAt, toast, queryClient]);
}

function Item({ item, ready, theme, onSeen, busy }: { item: QueueItem; ready: boolean; theme: PluginButtonContentProps["theme"]; onSeen?: () => void; busy?: boolean }) {
  const [copied, setCopied] = useState("");
  const muted = { color: theme.colors.foregroundMuted, fontSize: 13 };
  const text = { color: theme.colors.foreground, fontSize: 14 };
  const button = { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 4 };
  const copy = () => {
    copyText(item.command).then(
      () => setCopied("Скопійовано"),
      () => setCopied("Не вдалося скопіювати"),
    );
  };
  return (
    <View style={{ gap: 4, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: theme.colors.border, opacity: ready && item.seen ? 0.6 : 1 }}>
      <Text style={[text, { fontWeight: "600" }]}>{item.title}</Text>
      {ready && item.why ? <Text style={muted}>{item.why}</Text> : null}
      {!ready && item.ready_when ? <Text style={muted}>{item.ready_when}</Text> : null}
      {item.task ? <Text style={muted}>{item.task}</Text> : null}
      {ready && item.command ? (
        <Text selectable style={{ ...text, fontFamily: "monospace", fontSize: 12, backgroundColor: theme.colors.surface1 }}>
          {item.command}
        </Text>
      ) : null}
      {ready ? (
        <View style={{ flexDirection: "row", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          {item.command ? (
            <Pressable accessibilityRole="button" accessibilityLabel={`Copy the command of ${item.title}`} onPress={copy} style={button}>
              <Text style={text}>Copy</Text>
            </Pressable>
          ) : null}
          {!item.seen && onSeen ? (
            <Pressable accessibilityRole="button" accessibilityLabel={`Переглянуто: ${item.title}`} disabled={busy} onPress={onSeen} style={[button, busy ? { opacity: 0.5 } : null]}>
              <Text style={text}>Переглянуто</Text>
            </Pressable>
          ) : null}
          {copied ? <Text style={muted}>{copied}</Text> : null}
        </View>
      ) : null}
    </View>
  );
}

/** The bell's popover: what is ready for the owner, then what waits, and why the file is not read. */
export function OwnerQueuePopover({ theme, layout }: PluginButtonContentProps) {
  const queryClient = useQueryClient();
  const queue = useOwnerQueue();
  const mark = useRpc(ownerQueueSeenRpc);
  const marking = useMutation({
    mutationFn: (input: Parameters<typeof mark>[0]) => mark(input),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: KEY });
      refreshOwnerQueueBells();
    },
  });
  const [open, setOpen] = useState(false);
  const data = queue.data;
  const muted = { color: theme.colors.foregroundMuted, fontSize: 13 };
  const error = data?.error || (marking.data && !marking.data.ok ? marking.data.error : "") || (queue.isError ? `Не вдалося прочитати: ${String(queue.error)}` : "");
  return (
    <View style={{ flex: 1, minHeight: 0, padding: layout.compact ? 12 : 16, gap: 8, backgroundColor: theme.colors.surface0 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "600" }}>
          {TITLE}
        </Text>
        {data?.unseen ? (
          <Pressable accessibilityRole="button" disabled={marking.isPending} onPress={() => marking.mutate({ items: data.ready.filter((i) => !i.seen).map((i) => ({ id: i.id, ready_at: i.ready_at })) })}>
            <Text style={{ color: theme.colors.accent, fontSize: 14 }}>Усе переглянуто</Text>
          </Pressable>
        ) : null}
      </View>
      {data?.reason ? <Text style={{ color: theme.colors.statusWarning, fontSize: 13 }}>{`${data.reason}. Показано останній прочитаний стан${data.read_at ? ` (${data.read_at})` : ""}.`}</Text> : null}
      {error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{error}</Text> : null}
      <ScrollView style={{ flex: 1 }}>
        {data && !data.ready.length ? <Text style={muted}>Нічого не чекає на тебе</Text> : null}
        {(data?.ready ?? []).map((item) => (
          <Item key={`${item.id}:${item.ready_at}`} item={item} ready theme={theme} busy={marking.isPending} onSeen={() => marking.mutate({ items: [{ id: item.id, ready_at: item.ready_at }] })} />
        ))}
        {data?.waiting.length ? (
          <View style={{ paddingTop: 8 }}>
            <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} aria-expanded={open} onPress={() => setOpen(!open)}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>{`${open ? "▾" : "▸"} Чекає на умову: ${data.waiting.length}`}</Text>
            </Pressable>
            {open ? data.waiting.map((item) => <Item key={item.id} item={item} ready={false} theme={theme} />) : null}
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}

/** Settings → Paseo Dash: the queue file's absolute path; empty turns the bell off. */
export function OwnerQueueSettings() {
  const queryClient = useQueryClient();
  const read = useRpc(ownerQueueSettingsRpc);
  const write = useRpc(ownerQueueSettingsSetRpc);
  const settings = useQuery({ queryKey: ["dashboard", "owner-queue", "settings"], queryFn: () => read({}) });
  const [path, setPath] = useState<string | undefined>();
  const saving = useMutation({
    mutationFn: (value: string) => write({ path: value }),
    onSettled: () => {
      void settings.refetch();
      void queryClient.invalidateQueries({ queryKey: KEY });
      // The daemon read the new path while it saved; the bells follow now.
      refreshOwnerQueueBells();
    },
  });
  const saved = settings.data?.path ?? "";
  const error = settings.data?.error || (saving.data && !saving.data.ok ? saving.data.error : "") || (saving.isError ? String(saving.error) : "");
  return (
    <SettingsSection title="Черга власника">
      <SettingsCard>
        <SettingsInput
          key={saved}
          label="Файл черги власника"
          hint="Абсолютний шлях до JSON-файлу, який пишуть інші сесії. Порожнє: дзвіночок вимкнено. Плагін лише читає файл і нічого з нього не виконує."
          initialValue={saved}
          placeholder="/Users/me/…/owner-queue.json"
          onChangeText={setPath}
        />
        <SettingsAction
          label="Зберегти"
          hint={saved || "вимкнено"}
          actionLabel={saving.isPending ? "Зберігаю…" : "Зберегти"}
          disabled={saving.isPending || path === undefined || path.trim() === saved}
          error={error || null}
          onPress={() => saving.mutate((path ?? "").trim())}
        />
        {settings.isError ? <SettingsRow label="Не вдалося прочитати" hint={String(settings.error)} error={String(settings.error)} /> : null}
      </SettingsCard>
    </SettingsSection>
  );
}
