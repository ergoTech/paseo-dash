import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { ScrollView, Text, View } from "react-native";
import type { SpaceTab } from "../shared/nav-groups.ts";
import { useReachable } from "./changes.ts";
import { Button, ItemRow, Section, type Styles, Toggle } from "./common.tsx";
import { SpaceFilter } from "./labels.tsx";
import { liveState, syncedAt } from "./live-state.ts";
import { ManagedQueueSection, useQueue } from "./managed-queue.tsx";
import { useShow } from "./nav.ts";
import { useAutopilot, useSetAutopilot } from "./queue.tsx";

/**
 * The grouped navigation's Execution view: what starts work by itself on this Mac, in the order one
 * check takes it (server/autopilot.ts), and what turning each off or pausing it reaches. Every switch
 * here is about starts still to come; none of them stops an agent.
 */

type Theme = PluginScreenProps["theme"];
type Choices = { key: string; name: string }[] | undefined;

export function ExecutionView({ only, onOnly, space, spaces, theme, styles, onView }: {
  /** The all-spaces space filter, kept by the space screen. */
  only: string;
  onOnly: (space: string) => void;
  space: string;
  spaces: Choices;
  theme: Theme;
  styles: Styles;
  onView: (tab: SpaceTab) => void;
}) {
  const show = useShow();
  const asked = space || only;
  const query = useAutopilot();
  const state = liveState(query, useReachable());
  const a = state.data;
  const stale = state.phase === "stale" ? syncedAt(new Date(state.at).toISOString()) : "";
  const set = useSetAutopilot();
  const queueQuery = useQueue();
  const queue = queueQuery.data;
  const flags = a?.flags.filter((f) => !asked || f.space.toLowerCase() === asked.toLowerCase()) ?? [];
  const tasks = flags.filter((f) => f.task);
  const lines = flags.filter((f) => !f.task);
  const projects = queue?.projects.filter((p) => !asked || p.space.toLowerCase() === asked.toLowerCase()) ?? [];
  // With a project listed, the queue's own section says its error.
  const queueError = queueQuery.isError ? String(queueQuery.error) : !projects.length ? (queue?.error ?? "") : "";
  const rows = (list: typeof flags) =>
    list.map((f) => (
      <View key={`${f.space}:${f.task || f.project}`} style={[styles.row, { flexWrap: "wrap" }]}>
        <View style={{ flex: 1, minWidth: 200 }}>
          <ItemRow
            glyph={f.paused ? "failed" : "todo"}
            space={spaces ? f.space : undefined}
            title={f.task ? f.title : `line ${f.project}`}
            note={[f.task, f.state].filter(Boolean).join(" · ")}
            onPress={f.task ? () => show.task(f.task, { title: f.title }) : undefined}
            theme={theme}
            styles={styles}
          />
        </View>
        {f.paused ? <Button label="Resume" accessibilityLabel={`Resume ${f.task || f.project}`} ghost onPress={() => void set({ space: f.space, task: f.task || undefined, project: f.project || undefined, resume: true })} styles={styles} /> : null}
        <Button label="Off" accessibilityLabel={`Turn off ${f.task || f.project}`} ghost onPress={() => void set({ space: f.space, task: f.task || undefined, project: f.project || undefined, on: false })} styles={styles} />
      </View>
    ));
  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingTop: 12 }]}>
      {spaces ? <SpaceFilter spaces={spaces} value={only} onChange={onOnly} styles={styles} /> : null}
      <View style={styles.card}>
        <Text style={styles.heading}>What can start work by itself on this Mac</Text>
        <Text style={styles.text}>Each check starts at most one task: the first that can, task switches first, then line switches, then the managed queue.</Text>
        <Text style={styles.text}>Turning off or pausing anything here stops later starts only. An agent already at work, or being started, goes on: stop it in its chat.</Text>
      </View>
      {state.phase === "initial" ? <Text style={styles.muted}>Reading…</Text> : null}
      {state.phase === "failed" ? <Text style={styles.error}>{`Could not read: ${state.reason}`}</Text> : null}
      {stale ? <Text style={styles.error} accessibilityLiveRegion="polite">{`Not current: showing what was read at ${stale}. ${state.reason}`}</Text> : null}
      {a ? (
        <View style={{ gap: 4 }}>
          <Text style={styles.text}>{`${a.running} of ${a.max_running} places at work on this Mac`}</Text>
          {a.limits.map((l) => (
            <Text key={l.provider} style={styles.error}>{`${l.provider ? `Automatic ${l.provider} starts` : "All automatic starts"} wait for a usage limit until ${new Date(l.until).toLocaleString()}: ${l.source}`}</Text>
          ))}
          {a.floor?.hold ? <Text style={styles.error}>{`Automatic starts wait: ${a.floor.hold}`}</Text> : null}
          <View style={styles.row}>
            <Button label="See what is working" ghost onPress={() => onView("live")} styles={styles} />
          </View>
        </View>
      ) : null}
      <Section title={`1 · Task switches · ${a ? tasks.length : "–"}`} styles={styles}>
        <Text style={styles.muted}>Checked first, in the order saved. One switch starts its task once. Off removes that one request; a failed start pauses it until Resume.</Text>
        {a && !tasks.length ? <Text style={styles.muted}>No task is switched on.</Text> : null}
        {rows(tasks)}
      </Section>
      <Section title="New tasks" styles={styles}>
        <Text style={styles.muted}>A new ready task can ask for its own start: it is saved as a task switch and has that priority. Changing this affects tasks created from now on; saved switches stay until you turn them off. It is this Mac's choice for every space.</Text>
        {a ? <Toggle label="Start new ready tasks on this Mac" value={a.start.new_tasks} onChange={(on) => void set({ start_new_tasks: on })} theme={theme} /> : null}
      </Section>
      <Section title={`2 · Line switches · ${a ? lines.length : "–"}`} styles={styles}>
        <Text style={styles.muted}>Checked after task switches. A project's ready tasks start one at a time and the switch stays on. Off, or its pause after a failure or a release, holds that line's next starts; task switches of the project still start.</Text>
        {a && !lines.length ? <Text style={styles.muted}>No line is switched on. Turn one on from its line's screen.</Text> : null}
        {rows(lines)}
      </Section>
      <Section title="3 · Managed queue" styles={styles}>
        <Text style={styles.muted}>Checked last, for one project at a time. Pause or Turn off holds the queue's next starts, one waiting its turn included; its runs go on, and task and line switches still start.</Text>
        {queueError ? <Text style={styles.error}>{`Could not read the managed queue: ${queueError}`}</Text> : null}
        {projects.length ? <ManagedQueueSection key={asked} space={asked} styles={styles} theme={theme} /> : queueError ? null : <Text style={styles.muted}>{queue ? "No project here can have a queue yet." : "Not read yet."}</Text>}
      </Section>
      <Text style={styles.muted}>Another machine has its own switches, which are not shown here.</Text>
    </ScrollView>
  );
}
