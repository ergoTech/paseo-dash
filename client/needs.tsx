import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, TextInput, View } from "react-native";
import type { Glyph } from "../shared/map.ts";
import type { NeedsKind, overviewRpc } from "../shared/overview.ts";
import { tasksSendBackRpc } from "../shared/ui.ts";
import { Button, type Styles } from "./common.tsx";
import { useRefresh } from "./forms.tsx";

/** What the Live tab and the Decisions view share to show a "needs you" item and to answer it. */

type Theme = PluginScreenProps["theme"];

export type NeedsItem = NonNullable<RpcOutput<typeof overviewRpc>["needs_you"]>[number];

/** What each kind of "needs you" item asks for, before its reason. */
const NEEDS_LABEL: Record<NeedsKind, string> = {
  permission: "asks permission",
  question: "asks you",
  failed: "agent failed",
  sync: "not pushed",
  answer: "agent waits",
  subagent: "sub-agent open",
  gone: "agent gone",
  stopped: "agent stopped",
  checkout: "mark done once landed",
  closed: "PR/MR closed",
  partial: "partly merged",
  merged: "merged, not done",
  accept: "accept or send back",
  qa: "QA card not settled",
  merge: "merge in this order",
  reconcile: "left to you",
  ci: "waiting for CI",
};

export const NEEDS_GLYPH: Record<NeedsKind, Glyph> = {
  permission: "needs_you",
  question: "needs_you",
  failed: "failed",
  sync: "failed",
  answer: "needs_you",
  subagent: "needs_you",
  // An agent gone with the step the owner's: no failure, the map's `!` (server/gone.ts).
  gone: "needs_you",
  // A stopped agent is no failure either: the map draws it `!` too (server/map/read.ts).
  stopped: "needs_you",
  // A tracked trunk checkout's end is no failure: the map's mark for it too.
  checkout: "elsewhere",
  closed: "review",
  partial: "review",
  merged: "review",
  accept: "review",
  qa: "needs_you",
  merge: "review",
  reconcile: "needs_you",
  ci: "working",
};

/** A stopped run says what became of its chat, once read. */
const CHAT_LABEL = { closed: "chat closed", archived: "chat archived", gone: "agent gone" } as const;
/** A hold whose agent is gone says where its run stopped: this Mac, with or without its record. */
const goneWhere = (gone: NonNullable<NeedsItem["gone"]>) => (gone.record ? "stopped · this Mac" : "no record · this Mac");
export const needLabel = (item: NeedsItem) =>
  item.gone
    ? `${item.kind === "gone" ? NEEDS_LABEL.gone : `agent gone · ${NEEDS_LABEL[item.kind]}`} · ${goneWhere(item.gone)}`
    : item.kind === "stopped" && item.chat
      ? CHAT_LABEL[item.chat.state]
      : NEEDS_LABEL[item.kind];

/** How long ago, as a person glances at it: "5m", "3h", "2d"; "" when unknown. */
export function ago(iso: string): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

/** The longest answer tasks.send-back takes. */
const REPLY_MAX = 4000;

/** An answer to the agent of a task in progress: the words typed, and their sending. */
export function useReply(task: string, onSent?: () => void) {
  const send = useRpc(tasksSendBackRpc);
  const toast = useToast();
  const refresh = useRefresh();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const reply = async () => {
    setBusy(true);
    try {
      const answer = await send({ task, comment: text, reply: true });
      if (answer.ok) {
        toast.show(`Sent to the agent of ${task}`, { variant: "success" });
        setText("");
        onSent?.();
      } else toast.error(answer.error);
      refresh();
    } catch (failure) {
      toast.error(`Unknown whether it was sent: ${String((failure as Error)?.message ?? failure)}`);
    } finally {
      setBusy(false);
    }
  };
  return { text, setText, busy, reply };
}

export function ReplyInput({ answer, title, theme, styles }: { answer: ReturnType<typeof useReply>; title: string; theme: Theme; styles: Styles }) {
  const { text, setText, busy, reply } = answer;
  return (
    <View style={[styles.row, { gap: 6 }]}>
      <TextInput
        value={text}
        onChangeText={setText}
        placeholder="Your answer, sent to the agent as written"
        placeholderTextColor={theme.colors.foregroundMuted}
        accessibilityLabel={`Answer the agent of ${title}`}
        multiline
        style={[styles.text, { flex: 1, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, padding: 8 }]}
      />
      <Button label={busy ? "Sending…" : "Send"} disabled={busy || !text.trim() || text.length > REPLY_MAX} onPress={() => void reply()} styles={styles} />
    </View>
  );
}

/** The chats of a stopped run besides the row's own button: the run's closed or archived one, and every unarchived sub-agent. */
export function ChatLinks({ chat, shown, navigation, styles }: { chat: NonNullable<NeedsItem["chat"]>; shown: string; navigation: NonNullable<PluginScreenProps["navigation"]>; styles: Styles }) {
  const subs = chat.sub_agents.filter((sub) => sub.id !== shown);
  const own = chat.state !== "gone" && chat.id !== shown;
  if (!own && !subs.length) return null;
  return (
    <View style={[styles.row, { flexWrap: "wrap", gap: 6 }]}>
      {own ? <Button label={`Open the run's ${chat.state} chat`} ghost onPress={() => navigation.openAgent({ agentId: chat.id })} styles={styles} /> : null}
      {subs.map((sub) => (
        <Button key={sub.id} label={`Open sub-agent ${sub.id.slice(0, 8)} (${sub.state.replace("_", " ")})`} ghost onPress={() => navigation.openAgent({ agentId: sub.id })} styles={styles} />
      ))}
    </View>
  );
}
