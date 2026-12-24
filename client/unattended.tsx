import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { tasksApproveRpc, tasksUnattendedRpc } from "../shared/ui.ts";
import { Actions, Diff } from "./actions.tsx";
import { Button, REFRESH_MS, type Styles } from "./common.tsx";
import { useRefresh } from "./forms.tsx";

type Theme = PluginScreenProps["theme"];

function useUnattended(task: string) {
  const read = useRpc(tasksUnattendedRpc);
  return useQuery({ queryKey: ["dashboard", "unattended", task], queryFn: () => read({ task }), refetchInterval: REFRESH_MS });
}

/**
 * Whether a start nobody presses (autopilot, managed queue) may send these instructions, and which
 * other rules of this Mac could select the card (server/unattended.ts).
 */
export function UnattendedSection({ task, onReview, styles }: { task: string; onReview: () => void; styles: Styles }) {
  const query = useUnattended(task);
  const data = query.data;
  if (query.isError) return <Text style={styles.error}>{`Could not read the approval: ${String(query.error)}`}</Text>;
  if (!data) return null;
  if (data.error) return <Text style={styles.error}>{data.error}</Text>;
  const waiting = data.parts.filter((p) => p.state === "none" || p.state === "changed");
  return (
    <View style={{ gap: 4 }}>
      {waiting.length ? (
        <>
          <Text style={styles.text}>{`Not approved for unattended starts: ${waiting.map((p) => `${p.name}${p.state === "changed" ? " (changed since you approved)" : ""}`).join(", ")}.`}</Text>
          <Text style={styles.muted}>Showing them here approves nothing. The autopilot and the managed queue wait for your approval.</Text>
          <View style={[styles.row, { flexWrap: "wrap" }]}>
            <Button label="Review and approve…" ghost onPress={onReview} styles={styles} />
          </View>
        </>
      ) : (
        <Text style={styles.muted}>
          {data.parts.some((p) => p.state === "confirmed")
            ? "The start you confirmed covers these instructions, for that start only. An edit, a new title or a move to another project is not covered."
            : "Instructions approved for unattended starts. An edit, a new title or a move to another project needs a new approval."}
        </Text>
      )}
      {data.rules.map((rule) => (
        <Text key={rule} style={styles.muted}>{`Another rule: ${rule}.`}</Text>
      ))}
    </View>
  );
}

/** The explicit approval: what is not approved, shown, and one button for exactly those texts. */
export function ApproveDialog({ task, onClose, styles, theme }: { task: string; onClose: () => void; styles: Styles; theme: Theme }) {
  const query = useUnattended(task);
  const approve = useRpc(tasksApproveRpc);
  const refresh = useRefresh();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // What the dialog shows is fixed when it first has it: a version the poll brings in later is not approved unread.
  const [shown, setShown] = useState<NonNullable<typeof query.data>["parts"]>();
  const waiting = query.data && !query.data.error ? query.data.parts.filter((p) => p.state === "none" || p.state === "changed") : undefined;
  if (!shown && waiting && !query.isFetching) setShown(waiting);
  const stale = Boolean(shown && waiting && waiting.map((p) => p.hash).join() !== shown.map((p) => p.hash).join());
  const go = async () => {
    setBusy(true);
    setError("");
    try {
      const answer = await approve({ task, hashes: shown!.map((p) => p.hash) });
      refresh();
      if (answer.ok) onClose();
      else setError(answer.error);
    } catch (failure) {
      setError(`Unknown whether they were approved: ${String((failure as Error)?.message ?? failure)}`);
      refresh();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="Approve for unattended starts" open onOpenChange={(next) => (next ? undefined : onClose())}>
      <Modal.Content>
        {!shown && !query.isError && !query.data?.error ? <Text style={styles.muted}>Reading the instructions…</Text> : null}
        {query.isError ? <Text style={styles.error}>{`Could not read the instructions: ${String(query.error)}`}</Text> : null}
        {query.data?.error ? <Text style={styles.error}>{query.data.error}</Text> : null}
        {shown?.map((p) => (
          <View key={p.key} style={{ gap: 4 }}>
            <Text style={styles.muted}>{`${p.name}: ${p.state === "changed" ? "changed since you approved it" : "never approved"}${p.author ? ` (per git: ${p.author})` : ""}`}</Text>
            {p.scope ? <Text style={styles.text}>{`Title «${p.scope.title}», project ${p.scope.project || "(none)"}`}</Text> : null}
            <Diff lines={p.diff} theme={theme} styles={styles} />
          </View>
        ))}
        {shown ? <Text style={styles.muted}>Approving lets this Mac's autopilot and managed queue send exactly this text to an agent with your permissions, without asking again. It starts nothing by itself unless a switch or a queue already selects the card.</Text> : null}
        {stale ? <Text style={styles.error}>The instructions changed while this was open: close it and review them again.</Text> : null}
        {error ? <Text style={styles.error}>{error}</Text> : null}
        <Actions styles={styles}>
          <Button label="Close" ghost onPress={onClose} styles={styles} />
          <Button label={busy ? "Approving…" : "Approve"} disabled={busy || stale || !shown?.length} onPress={() => void go()} styles={styles} />
        </Actions>
      </Modal.Content>
    </Modal>
  );
}
