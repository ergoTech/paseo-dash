import type { RpcInput } from "@getpaseo/plugin";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { autopilotReadRpc, autopilotSetRpc, tasksNextRpc, tasksStartReadyRpc, uiTasksManualRpc } from "../shared/ui.ts";
import { CANDIDATE_GROUPS, startCandidatesRpc } from "../shared/api.ts";
import { Actions, StartDialog } from "./actions.tsx";
import { Button, FoldSection, ItemRow, REFRESH_MS, type Styles, Toggle } from "./common.tsx";
import { useRefresh } from "./forms.tsx";
import { useShow } from "./nav.ts";

type Theme = PluginScreenProps["theme"];

/**
 * Starting more than one task (D24): "Start next" for the first task ready from this Mac, "Start ready
 * tasks" of a feature, and the cautious autopilot of one task or one project (server/autopilot.ts).
 */

/** The Tasks tab's filters as "Start next" sends them, and the status its list shows. */
export interface StartSelection {
  status?: RpcInput<typeof tasksNextRpc>["status"];
  /** The status in effect: the picked one, else the server's default. */
  shownStatus: string;
  mine: boolean;
  label: string;
  query: string;
}

/** Statuses whose list can hold a task ready to start: only a todo task is. */
const STARTABLE_STATUSES = new Set(["open", "todo", "all"]);

/**
 * "Start next": the first task ready to start from this Mac, through the ordinary start confirmation.
 * With a `selection`, the first of the tasks it lists. An answer asked for other filters is dropped.
 */
export function StartNextButton({ space, selection, styles, theme }: { space?: string; selection?: StartSelection; styles: Styles; theme: Theme }) {
  const next = useRpc(tasksNextRpc);
  const toast = useToast();
  const show = useShow();
  const input: RpcInput<typeof tasksNextRpc> = {
    space: space || undefined,
    status: selection?.status,
    mine: selection?.mine || undefined,
    label: selection?.label || undefined,
    query: selection?.query.trim() || undefined,
  };
  const key = JSON.stringify(input);
  const scope = selection
    ? [space || "all spaces", `status ${selection.shownStatus.replace("_", " ")}`, selection.mine ? "Mine" : "", selection.label ? `label ${selection.label}` : "", input.query ? `matching «${input.query}»` : ""].filter(Boolean).join(" · ")
    : "";
  const blocked = selection && !STARTABLE_STATUSES.has(selection.shownStatus) ? `Start next takes only todo tasks, and this list shows ${selection.shownStatus.replace("_", " ")}. Pick open, todo or all.` : "";
  const [picked, setPicked] = useState<{ task: string; title: string; key: string }>();
  const [busy, setBusy] = useState(false);
  // Counts the filters' changes: an answer counts only if none happened since it was asked, also when
  // they were changed back.
  const generation = useRef(0);
  useEffect(() => {
    generation.current += 1;
    setPicked(undefined);
    setBusy(false);
  }, [key]);
  const ask = async () => {
    const asked = generation.current;
    setBusy(true);
    try {
      const answer = await next(input);
      if (asked !== generation.current) return;
      if (answer.error) toast.show(answer.error);
      else {
        if (answer.passed_over) toast.show(answer.passed_over);
        setPicked({ task: answer.task, title: answer.title, key });
      }
    } catch (failure) {
      if (asked === generation.current) toast.error(`Could not read the next task: ${String((failure as Error)?.message ?? failure)}`);
    } finally {
      if (asked === generation.current) setBusy(false);
    }
  };
  const current = picked?.key === key ? picked : undefined;
  return (
    <>
      <Button label={busy ? "Finding…" : "Start next"} disabled={busy || Boolean(blocked)} onPress={() => void ask()} styles={styles} />
      {blocked ? <Text style={[styles.muted, { flex: 1 }]}>{blocked}</Text> : null}
      {current ? (
        <StartDialog
          task={current.task}
          title={current.title}
          note={scope ? `Start next picked ${current.task} from: ${scope}` : undefined}
          open
          onClose={() => setPicked(undefined)}
          onOpenTask={(id) => show.task(id, { title: id })}
          styles={styles}
          theme={theme}
        />
      ) : null}
    </>
  );
}

export function useAutopilot() {
  const read = useRpc(autopilotReadRpc);
  return useQuery({ queryKey: ["dashboard", "autopilot"], queryFn: () => read({}), refetchInterval: REFRESH_MS });
}

export function useSetAutopilot() {
  const set = useRpc(autopilotSetRpc);
  const toast = useToast();
  const refresh = useRefresh();
  return async (input: Parameters<typeof set>[0]) => {
    try {
      const answer = await set(input);
      if (!answer.ok) toast.error(answer.error);
    } catch (failure) {
      toast.error(`Unknown whether it changed: ${String((failure as Error)?.message ?? failure)}`);
    } finally {
      refresh();
    }
  };
}

/** Keeps one task manual only, or lets automatic starts take it again (03-model.md, Manual only). */
export function ManualOnlyToggle({ task, value, theme }: { task: string; value: boolean; theme: Theme }) {
  const set = useRpc(uiTasksManualRpc);
  const toast = useToast();
  const refresh = useRefresh();
  const change = async (manual_only: boolean) => {
    try {
      const answer = await set({ task, manual_only });
      if (!answer.ok) toast.error(answer.error);
      else toast.show(manual_only ? `${task} is manual only: nothing starts it on its own` : `${task}: automatic starts may take it again`, { variant: "success" });
    } catch (failure) {
      toast.error(`Unknown whether it changed: ${String((failure as Error)?.message ?? failure)}`);
    } finally {
      refresh();
    }
  };
  return <Toggle label="Manual only: nothing on any Mac starts it on its own" value={value} onChange={(on) => void change(on)} theme={theme} />;
}

/** The autopilot switch of one task or one project, with what it waits for. */
export function AutopilotToggle({ space, task, project, styles, theme }: { space: string; task?: string; project?: string; styles: Styles; theme: Theme }) {
  const state = useAutopilot().data;
  const set = useSetAutopilot();
  const flag = state?.flags.find((f) => f.space === space && (task ? f.task === task : f.project === project && !f.task));
  const label = task ? "Autopilot: start it on this Mac once it is ready" : "Autopilot: start this line's ready tasks on this Mac, one at a time";
  return (
    <View style={{ gap: 4 }}>
      <Toggle label={label} value={Boolean(flag)} onChange={(on) => void set({ space, task, project, on })} theme={theme} />
      {state && !state.error ? (
        <Text style={styles.muted}>{flag ? "Flag saved on this Mac. It is checked after each sync of the plans and when a run here stops, and stays until you turn it off or, for one task, it starts." : "No flag saved: this switch starts nothing."}</Text>
      ) : null}
      {flag?.state ? <Text style={flag.paused ? styles.error : styles.muted}>{flag.state}</Text> : null}
      {flag?.paused ? <Button label="Resume" ghost onPress={() => void set({ space, task, project, resume: true })} styles={styles} /> : null}
    </View>
  );
}

/** Live's view of the autopilot: what is on, what it waits for, and what it started lately. */
export function AutopilotSection({ styles, theme }: { styles: Styles; theme: Theme }) {
  const query = useAutopilot();
  const set = useSetAutopilot();
  const show = useShow();
  const a = query.data;
  if (!a || (!a.flags.length && !a.started.length)) return null;
  // A live run with no agent at work takes no place; its task still waits for the person (Needs you).
  const idle = a.runs.filter((r) => !r.holds_place).length;
  return (
    <FoldSection
      title="Autopilot"
      summary={[`${a.running}/${a.max_running} runs at work here`, idle ? `${idle} more held with no agent at work` : "", `${a.flags.length} switched on`, a.flags.some((f) => f.paused) ? "paused" : "", a.limits.length ? `${a.limits.map((l) => l.provider || "every provider").join(", ")} held by a usage limit` : "", a.floor?.hold ? "waits for the usage floor" : ""].filter(Boolean).join(" · ")}
      styles={styles}
    >
      {a.error ? <Text style={styles.error}>{a.error}</Text> : null}
      {a.limits.map((l) => (
        <Text key={l.provider} style={styles.muted}>{`${l.provider ? `Automatic ${l.provider} starts` : "All automatic starts"} wait for a usage limit until ${new Date(l.until).toLocaleString()}: ${l.source}`}</Text>
      ))}
      {a.floor?.hold ? <Text style={styles.muted}>{`Starts wait: ${a.floor.hold}`}</Text> : null}
      {a.flags.map((f) => (
        <View key={`${f.space}:${f.task || f.project}`} style={styles.row}>
          <View style={{ flex: 1 }}>
            <ItemRow
              glyph={f.paused ? "failed" : "todo"}
              title={f.task ? `${f.title}` : `line ${f.project}`}
              note={[f.space, f.task || "every ready task, one at a time", f.state].filter(Boolean).join(" · ")}
              onPress={f.task ? () => show.task(f.task, { title: f.title }) : undefined}
              theme={theme}
              styles={styles}
            />
          </View>
          {f.paused ? <Button label="Resume" ghost onPress={() => void set({ space: f.space, task: f.task || undefined, project: f.project || undefined, resume: true })} styles={styles} /> : null}
          <Button label="Off" ghost onPress={() => void set({ space: f.space, task: f.task || undefined, project: f.project || undefined, on: false })} styles={styles} />
        </View>
      ))}
      {a.started.slice(0, 5).map((s) => (
        <ItemRow key={`${s.task}:${s.at}`} glyph="working" title={s.title} note={`started by the autopilot · ${s.task} · ${new Date(s.at).toLocaleString()}`} onPress={() => show.task(s.task, { title: s.title })} theme={theme} styles={styles} />
      ))}
    </FoldSection>
  );
}

/** How Live names each group of start_candidates. */
const GROUP_TITLES: Record<(typeof CANDIDATE_GROUPS)[number], string> = {
  outside_chat: "A chat outside the dashboard works on it",
  agent: "For an agent now",
  check: "A person says first (label reads like a person's)",
  decision: "Waits for a decision",
  qa_environment: "Waits for QA, an environment, a device or access",
  merged: "Merged already: acceptance left",
  person: "Left to a person",
  dependencies: "Waits for other tasks",
  not_here: "Project not on this Mac",
};

/**
 * Live's "What can start": this Mac's places (at work, launching, stopped, in review, free, a usage
 * limit) and the todo tasks grouped by what they wait for, in the board's order. Read only: nothing
 * here starts a task; each row opens the task, whose screen starts it.
 */
export function StartCandidatesSection({ space, styles, theme }: { space?: string; styles: Styles; theme: Theme }) {
  const read = useRpc(startCandidatesRpc);
  const show = useShow();
  const [open, setOpen] = useState<string>("agent");
  const query = useQuery({ queryKey: ["dashboard", "candidates", space ?? ""], queryFn: () => read({ space: space || undefined, limit: 50 }), refetchInterval: REFRESH_MS });
  const c = query.data;
  if (!c) return null;
  const s = c.slots;
  const places = s.max
    ? `${s.active} of ${s.max} places at work${s.launching ? ` (${s.launching} launching)` : ""} · ${s.free} free${s.stopped ? ` · ${s.stopped} stopped, holding none` : ""}${s.review ? ` · ${s.review} in review, holding none` : ""}`
    : "";
  return (
    <FoldSection title="What can start" summary={[`${c.counts.agent ?? 0} for an agent`, places, s.hold ? "start held" : ""].filter(Boolean).join(" · ")} styles={styles}>
      {c.error ? <Text style={styles.error}>{c.error}</Text> : null}
      {places ? <Text style={styles.muted}>{places}</Text> : null}
      {s.hold ? <Text style={styles.error}>{s.hold}</Text> : null}
      <View style={[styles.row, { flexWrap: "wrap" }]}>
        {CANDIDATE_GROUPS.filter((g) => (c.counts[g] ?? 0) > 0).map((g) => (
          <Button key={g} label={`${GROUP_TITLES[g]} · ${c.counts[g]}`} ghost={open !== g} onPress={() => setOpen(g)} styles={styles} />
        ))}
      </View>
      {c.tasks
        .filter((t) => t.group === open)
        .map((t) => (
          <ItemRow
            key={t.id}
            glyph={t.group === "agent" ? "todo" : t.group === "dependencies" ? "blocked" : "needs_you"}
            title={`${t.order}. ${t.title}`}
            note={[t.id, t.reason, t.group === "agent" && !t.codes.length ? "" : `Next: ${t.next}`, t.start_with, t.checked ? `checked ${t.checked}` : t.group === "agent" ? "not checked by a person" : "", t.overlap].filter(Boolean).join(" · ")}
            onPress={() => show.task(t.id, { title: t.title })}
            theme={theme}
            styles={styles}
          />
        ))}
      <Text style={styles.muted}>{c.note}</Text>
    </FoldSection>
  );
}

/** "Start ready tasks" of a feature: a confirmation naming them, then one start after another. */
export function StartReadyButton({ feature, ready, left, styles }: { feature: string; ready: { id: string; title: string }[]; left: { id: string; reason: string }[]; styles: Styles }) {
  const start = useRpc(tasksStartReadyRpc);
  const toast = useToast();
  const refresh = useRefresh();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  if (!ready.length) return null;
  const go = async () => {
    setBusy(true);
    setResult("");
    try {
      const answer = await start({ feature, tasks: ready.map((t) => t.id) });
      refresh();
      if (answer.error) return setResult(answer.error);
      const skipped = answer.skipped.map((s) => `${s.id}: ${s.reason}`).join("\n");
      toast.show(`Started ${answer.started.length} of ${answer.started.length + answer.skipped.length}`, { variant: answer.skipped.length ? "warning" : "success" });
      if (skipped) setResult(skipped);
      else setOpen(false);
    } catch (failure) {
      setResult(`Unknown how many started: ${String((failure as Error)?.message ?? failure)}`);
      refresh();
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button label={`Start ready tasks (${ready.length})`} ghost onPress={() => setOpen(true)} styles={styles} />
      {open ? (
        <Modal title="Start ready tasks" open onOpenChange={(next) => (next ? undefined : setOpen(false))}>
          <Modal.Content>
            <Text style={styles.text}>These start, each as a confirmed start does: its own workspace and agent, with the task's profile and mode. One whose instructions you have not seen as they are now is skipped until you open it.</Text>
            {ready.map((t) => (
              <Text key={t.id} style={styles.muted}>{`${t.id} · ${t.title}`}</Text>
            ))}
            {left.length ? <Text style={styles.text}>These stay with a person:</Text> : null}
            {left.map((t) => (
              <Text key={t.id} style={styles.muted}>{`${t.id} · ${t.reason}`}</Text>
            ))}
            {result ? <Text style={styles.error}>{result}</Text> : null}
            <Actions styles={styles}>
              <Button label="Close" ghost onPress={() => setOpen(false)} styles={styles} />
              <Button label={busy ? "Starting…" : "Start them"} disabled={busy} onPress={() => void go()} styles={styles} />
            </Actions>
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}
