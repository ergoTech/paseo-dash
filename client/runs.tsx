import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { ExternalLink, Markdown } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { type HealthState, taskHealthRpc, type TokenCounts } from "../shared/health.ts";
import { recoveryCancelRpc } from "../shared/recovery.ts";
import { taskRunsRpc } from "../shared/views.ts";
import { syncedAt } from "./live-state.ts";
import { Button, isWebUrl, REFRESH_MS, Section, type Styles } from "./common.tsx";

/**
 * The task's earlier runs (04-ux.md, Surfaces): every run the plan's commits know except the live one,
 * which the Run section shows, newest first. A run this machine started leads to its agent in Paseo;
 * another machine's run says where its agent is.
 */
export function EarlierRuns({
  task,
  styles,
  theme,
  navigation,
  inWorkspace,
  handoffAbove,
}: {
  task: string;
  /** The run whose handoff the screen already shows as the task's latest one. */
  handoffAbove?: string;
  styles: Styles;
  theme: PluginScreenProps["theme"];
  navigation: PluginScreenProps["navigation"];
  inWorkspace?: boolean;
}) {
  const read = useRpc(taskRunsRpc);
  const query = useQuery({ queryKey: ["dashboard", "task-runs", task], queryFn: () => read({ task }), refetchInterval: REFRESH_MS, enabled: Boolean(task) });
  const answer = query.data;
  const runs = answer?.runs.filter((run) => !run.live) ?? [];
  const error = query.isError ? `Could not read the earlier runs: ${String(query.error)}` : answer?.found ? answer.error : "";
  if (!runs.length && !error) return null;
  return (
    <Section title={`Earlier runs · ${runs.length}`} styles={styles}>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {runs.map((run) => (
        <View key={run.id} style={[styles.card, { gap: 4 }]}>
          <Text style={styles.text}>{run.result}</Text>
          <Text style={styles.muted}>{[`${run.by || "someone"} on ${run.host || "an unknown machine"}`, run.branch, run.id].filter(Boolean).join(" · ")}</Text>
          <Text style={styles.muted}>{run.ended ? `${run.started} → ${run.ended}` : `started ${run.started}`}</Text>
          {run.pr ? (
            isWebUrl(run.pr) ? (
              <ExternalLink href={run.pr}>
                <Text style={[styles.text, { color: theme.colors.accent }]} numberOfLines={1}>
                  {run.pr}
                </Text>
              </ExternalLink>
            ) : (
              <Text style={styles.text} numberOfLines={1}>
                {run.pr}
              </Text>
            )
          ) : (
            <Text style={styles.muted}>No PR/MR recorded</Text>
          )}
          {run.progress ? <Text style={styles.text}>{run.progress}</Text> : null}
          {run.handoff && run.id === handoffAbove ? (
            <Text style={styles.muted}>Its handoff is the one shown above.</Text>
          ) : run.handoff ? (
            <>
              <Text style={styles.muted}>{`Handoff, ${run.handoff.at}`}</Text>
              <Markdown>{run.handoff.text}</Markdown>
            </>
          ) : null}
          {run.local ? (
            <>
              {run.local.lastMessage ? (
                <>
                  <Text style={styles.muted}>Latest from the agent</Text>
                  <Text style={styles.text}>{run.local.lastMessage}</Text>
                </>
              ) : null}
              <View style={[styles.row, { flexWrap: "wrap" }]}>
                {run.local.agentId && navigation ? <Button label="Open chat" ghost onPress={() => navigation.openAgent({ agentId: run.local!.agentId })} styles={styles} /> : null}
                {run.local.workspaceId && navigation && !inWorkspace ? (
                  <Button label="Open workspace" ghost onPress={() => navigation.openWorkspace({ workspaceId: run.local!.workspaceId })} styles={styles} />
                ) : null}
              </View>
              {run.local.stop ? <Text style={styles.text}>{run.local.stop}</Text> : null}
              {!run.local.agentId ? <Text style={styles.muted}>Started on this Mac, but no agent was made for it.</Text> : null}
            </>
          ) : (
            <Text style={styles.muted}>{run.elsewhere}</Text>
          )}
        </View>
      ))}
    </Section>
  );
}

const HEALTH_LABEL: Record<HealthState, string> = {
  elsewhere: "On another machine",
  unverified: "Not verified",
  stale: "Stale: not read",
  launching: "Starting",
  failed: "Failed",
  gone: "Agent gone",
  permission: "Waits for a permission",
  question: "Asks a question",
  child: "Sub-agent at work",
  check: "Checks running",
  running_call: "Long call running",
  quiet: "Quiet",
  working: "Working",
  waiting: "Waiting",
};

const TOKEN_LABEL: [keyof TokenCounts, string][] = [
  ["input", "input"],
  ["cached", "cached"],
  ["output", "output"],
  ["contextUsed", "context used"],
  ["contextMax", "context size"],
  ["costUsd", "USD"],
];

/**
 * The run's health in a few lines (server/health.ts), or why the managed queue has not started the
 * card. A read only: nothing here starts or stops anything.
 */
export function RunHealthView({ task, styles }: { task: string; styles: Styles }) {
  const read = useRpc(taskHealthRpc);
  const query = useQuery({ queryKey: ["dashboard", "task-health", task], queryFn: () => read({ task }), refetchInterval: REFRESH_MS, enabled: Boolean(task) });
  const cancel = useRpc(recoveryCancelRpc);
  const canceling = useMutation({ mutationFn: () => cancel({ task }), onSettled: () => query.refetch() });
  const canceled = (canceling.data && !canceling.data.ok ? canceling.data.error : "") || (canceling.isError ? `Unknown whether it was canceled: ${String(canceling.error)}` : "");
  const answer = query.data;
  const run = answer?.run;
  const error = query.isError ? `Could not read the run's health: ${String(query.error)}` : (answer?.error ?? "");
  if (!run && !answer?.queue && !error) return null;
  const when = (iso: string) => syncedAt(iso) || "not known";
  const tokens = run?.tokens;
  return (
    <Section title="Health" styles={styles}>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {/* A failed refresh keeps the last answer: it is said to be old. */}
      {query.isError && answer ? <Text style={styles.muted}>{`Shown as of ${when(new Date(query.dataUpdatedAt).toISOString())}`}</Text> : null}
      {answer?.queue ? <Text style={styles.text}>{`Queue: ${answer.queue}`}</Text> : null}
      {run ? (
        <View style={{ gap: 2 }}>
          <Text style={styles.text}>{`${HEALTH_LABEL[run.state]}: ${run.note}`}</Text>
          <Text style={styles.muted}>{`Last update ${when(run.lastUpdate)}${run.lastUpdateFrom ? ` (${run.lastUpdateFrom})` : ""} · Paseo last answered ${when(run.checkedAt)} · next check ${run.nextCheck ? when(run.nextCheck) : "not scheduled"}`}</Text>
          <Text style={styles.muted}>{[run.host, run.run, run.attempt ? `attempt ${run.attempt}` : "", run.agentId ? `agent ${run.agentId.slice(0, 8)}` : ""].filter(Boolean).join(" · ")}</Text>
          {tokens ? <Text style={styles.muted}>{`Reported usage: ${TOKEN_LABEL.filter(([key]) => tokens[key] !== undefined).map(([key, label]) => `${label} ${tokens[key]!.toLocaleString()}`).join(" · ")}`}</Text> : null}
          {run.monitorError ? <Text style={styles.text}>{`Reading its agent fails: ${run.monitorError}. Nothing is stopped or restarted because of it.`}</Text> : null}
          {run.recovery.map((line) => (
            <Text key={line} style={styles.text}>{`Pending: ${line}`}</Text>
          ))}
          {run.retryNote ? <Text style={styles.text}>{run.retryNote}</Text> : null}
          {run.retry ? <Button label="Cancel automatic retries" ghost onPress={() => canceling.mutate()} styles={styles} /> : null}
          {canceled ? <Text style={styles.error}>{canceled}</Text> : null}
          {run.events.map((event, i) => (
            <Text key={`${i}:${event.at}`} style={styles.muted} numberOfLines={2}>{`${when(event.at)} ${event.text}`}</Text>
          ))}
        </View>
      ) : null}
    </Section>
  );
}
