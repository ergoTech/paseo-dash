import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { BATCH_MAX, releaseTasksRpc } from "../shared/api.ts";
import type { overviewRpc } from "../shared/overview.ts";
import { Actions } from "./actions.tsx";
import { Button, FoldSection, ItemRow, type Styles } from "./common.tsx";
import { useRefresh } from "./forms.tsx";
import { ago, needLabel } from "./needs.tsx";

/**
 * Runs their agent left behind (server/gone.ts `isAbandoned`): folded, outside Needs you, and released
 * several at once after a confirmation. Nothing here releases without that.
 */

type Theme = PluginScreenProps["theme"];
type Item = RpcOutput<typeof overviewRpc>["abandoned"][number];
type Batch = RpcInput<typeof releaseTasksRpc>;
type To = "todo" | "done";

export function AbandonedSection({ items, total, spaces, onOpen, more, navigation, theme, styles }: {
  items: Item[];
  total: number;
  spaces: boolean;
  onOpen: (task: string, title: string) => void;
  more: React.ReactNode;
  navigation: PluginScreenProps["navigation"];
  theme: Theme;
  styles: Styles;
}) {
  const release = useRpc(releaseTasksRpc);
  const refresh = useRefresh();
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  /** The batch a person is asked to confirm; kept while its outcome is unknown, so a retry reuses its key. */
  const [batch, setBatch] = useState<{ request: Batch; to: To; merged: number; open: number }>();
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState("");
  const [unknown, setUnknown] = useState(false);
  // A row that left the list is no longer picked.
  const chosen = items.filter((item) => picked.has(item.task));
  // Merged work is not to be started again (server/reconcile/stopped.ts).
  const mergedPicked = chosen.some((item) => item.merged);
  if (!total && !batch) return null;

  const toggle = (task: string) => {
    const next = new Set(chosen.map((item) => item.task));
    if (!next.delete(task) && next.size < BATCH_MAX) next.add(task);
    setPicked(next);
  };
  const ask = (to: To) => {
    setReport("");
    setUnknown(false);
    setBatch({
      to,
      merged: chosen.filter((item) => item.merged).length,
      open: chosen.filter((item) => item.open_lines > 0).length,
      request: {
        key: `live-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        items: chosen.map((item) => ({ task: item.task, to, revision: item.revision })),
      },
    });
  };
  const go = async () => {
    if (!batch) return;
    // The revision holds the run and its class only: a row that has left the list since it was picked
    // (new unmerged work, a question) is not released. A retry of a sent batch goes on by its key.
    const now = new Map(items.map((item) => [item.task, item.revision]));
    if (!unknown && batch.request.items.some((item) => now.get(item.task) !== item.revision)) {
      setReport("The list has changed since you selected. Nothing was released: close this and select again.");
      return;
    }
    setBusy(true);
    try {
      const answer = await release(batch.request);
      // `ok` is false for any refused or queued item too; only a call with no items answered nothing.
      if (!answer.items.length) {
        setUnknown(false);
        setReport(answer.error);
        return;
      }
      const { applied, already, refused, unknown: queued } = answer.counts;
      setUnknown(queued > 0);
      setPicked(new Set());
      const lines = answer.items.flatMap((item) => (item.error || item.agent.startsWith("its agent could not") ? [`${item.id || item.task}: ${[item.error, item.agent].filter(Boolean).join("; ")}`] : []));
      setReport([`Released ${applied + already}, refused ${refused}, not confirmed ${queued}.`, ...lines].join("\n"));
    } catch (failure) {
      setUnknown(true);
      setReport(`Unknown whether they were released: ${String((failure as Error)?.message ?? failure)}`);
    } finally {
      setBusy(false);
      refresh();
    }
  };
  const count = batch?.request.items.length ?? 0;

  return (
    <FoldSection title={`Abandoned · ${total}`} summary="Their chat is archived or gone and nothing else waits. Releasing them is your call." styles={styles}>
      <View style={[styles.row, { flexWrap: "wrap", gap: 6 }]}>
        <Button label={`Select ${Math.min(items.length, BATCH_MAX)}`} ghost onPress={() => setPicked(new Set(items.slice(0, BATCH_MAX).map((item) => item.task)))} styles={styles} />
        <Button label="Clear" ghost disabled={!chosen.length} onPress={() => setPicked(new Set())} styles={styles} />
        <Button label={`Release to todo (${chosen.length})`} disabled={!chosen.length || mergedPicked} onPress={() => ask("todo")} styles={styles} />
        <Button label={`Release to done (${chosen.length})`} disabled={!chosen.length} onPress={() => ask("done")} styles={styles} />
      </View>
      {mergedPicked ? <Text style={styles.muted}>Release to todo is off: the selection has merged work, which is not to be started again.</Text> : null}
      {items.map((item) => (
        <View key={item.task} style={styles.row}>
          <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: picked.has(item.task) }} aria-checked={picked.has(item.task)} accessibilityLabel={`Select ${item.task} ${item.title}`} onPress={() => toggle(item.task)} style={{ padding: 8 }}>
            <Text style={styles.text}>{picked.has(item.task) ? "☑" : "☐"}</Text>
          </Pressable>
          <View style={{ flex: 1 }}>
            <ItemRow
              space={spaces ? item.space : undefined}
              title={item.title}
              note={[item.task, needLabel(item), ago(item.since), item.merged ? "work merged" : "", item.why].filter(Boolean).join(" · ")}
              onPress={() => onOpen(item.task, item.title)}
              theme={theme}
              styles={styles}
            />
          </View>
          {item.chat_id && navigation ? <Button label="Open chat" ghost onPress={() => navigation.openAgent({ agentId: item.chat_id })} styles={styles} /> : null}
        </View>
      ))}
      {more}
      <Modal title={batch ? `Release ${count} to ${batch.to}` : "Release"} open={Boolean(batch)} onOpenChange={(next) => (next || busy ? undefined : setBatch(undefined))}>
        <Modal.Content>
          <Text style={styles.text}>{`This ends the hold of ${count} run${count === 1 ? "" : "s"} and sets ${count === 1 ? "its task" : "their tasks"} to ${batch?.to}. Chats and workspaces stay.`}</Text>
          {batch?.to === "todo" ? <Text style={styles.text}>A task in todo can be started again, by automatic starts too if they are on.</Text> : null}
          {batch?.to === "done" && batch.open ? <Text style={styles.error}>{`${batch.open} of them still ${batch.open === 1 ? "has" : "have"} open acceptance lines.`}</Text> : null}
          {batch?.to === "done" && count > batch.merged ? <Text style={styles.error}>{`${count - batch.merged} of them ${count - batch.merged === 1 ? "has" : "have"} no confirmed merge.`}</Text> : null}
          {report ? <Text style={styles.text}>{report}</Text> : null}
          <Actions styles={styles}>
            <Button label="Close" ghost disabled={busy} onPress={() => setBatch(undefined)} styles={styles} />
            {!report || unknown ? <Button label={busy ? "Working…" : unknown ? "Check again" : "Release"} disabled={busy} onPress={() => void go()} styles={styles} /> : null}
          </Actions>
        </Modal.Content>
      </Modal>
    </FoldSection>
  );
}
