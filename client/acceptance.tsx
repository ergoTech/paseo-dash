import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { ExternalLink } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { acceptanceBrief, type Tone } from "../shared/acceptance.ts";
import { tasksDeliveryRpc } from "../shared/api.ts";
import type { taskViewRpc } from "../shared/views.ts";
import { isWebUrl, REFRESH_MS, Section, type Styles } from "./common.tsx";

type Theme = PluginScreenProps["theme"];
type TaskView = RpcOutput<typeof taskViewRpc>;

const MARK: Record<Tone, string> = { ok: "✓", bad: "✗", wait: "…", unknown: "?" };

function Link({ url, text, styles, theme, muted }: { url: string; text: string; styles: Styles; theme: Theme; muted?: boolean }) {
  const base = muted ? styles.muted : styles.text;
  if (!isWebUrl(url)) return <Text style={base}>{text}</Text>;
  return (
    <ExternalLink href={url}>
      <Text style={[base, { color: theme.colors.accent }]}>{text}</Text>
    </ExternalLink>
  );
}

/**
 * What a person needs to accept a task in review, in one place: the PR/MRs that are the card's, the
 * latest CI/tests and QA as the existing reads have them (unknown when none does, never green), the
 * acceptance lines still open and the one next step. Every fact comes from `task.view` and
 * `tasks.delivery`, the reads the sections below use; nothing is computed here (shared/acceptance.ts).
 * A screenshot is listed only when the agent's handoff or last message carries a link to one.
 */
export function AcceptanceBrief({ view: t, styles, theme }: { view: TaskView; styles: Styles; theme: Theme }) {
  const read = useRpc(tasksDeliveryRpc);
  // The same query the Delivery section reads: one answer for both.
  const query = useQuery({ queryKey: ["dashboard", "delivery", t.id], queryFn: () => read({ task: t.id }), refetchInterval: REFRESH_MS, enabled: t.delivery });
  const reading = t.delivery && query.isPending;
  const brief = acceptanceBrief({
    pr: t.pr ? { text: t.pr.text, url: t.pr.url } : null,
    prs: t.prs,
    merged: t.merged,
    acceptance: t.acceptance,
    agentTexts: [t.handoff?.text ?? "", t.run?.lastMessage ?? ""],
    waitNext: t.wait?.next,
    delivery: query.data,
  });
  const tone = (state: Tone) => (state === "bad" ? styles.error : state === "unknown" ? [styles.muted, { color: theme.colors.statusWarning }] : styles.text);
  return (
    <Section title="To accept" styles={styles}>
      <View style={[styles.card, { gap: 6 }]}>
        <Text style={styles.text}>{`Next${brief.next.by ? ` · ${brief.next.by}` : ""}: ${brief.next.text}`}</Text>
        {brief.prs.length ? (
          brief.prs.map((pr) => (
            <View key={pr.url} style={[styles.row, { flexWrap: "wrap", gap: 6 }]}>
              <Link url={pr.url} text={pr.label} styles={styles} theme={theme} />
              <Text style={styles.muted}>{[pr.state, pr.state === "open" || pr.state === "draft" ? (pr.checks ? `checks ${pr.checks}` : "checks not read") : ""].filter(Boolean).join(" · ")}</Text>
            </View>
          ))
        ) : (
          <Text style={styles.muted}>No PR/MR is known for this card.</Text>
        )}
        {brief.prsNote ? <Text style={styles.error}>{brief.prsNote}</Text> : null}
        <Text style={tone(brief.ci.tone)}>{reading ? "CI and tests: reading…" : `${MARK[brief.ci.tone]} CI and tests: ${brief.ci.text}`}</Text>
        <Text style={tone(brief.qa.tone)}>{reading ? "QA: reading…" : `${MARK[brief.qa.tone]} QA: ${brief.qa.text}`}</Text>
        {brief.open.length ? (
          <View style={{ gap: 2 }}>
            <Text style={styles.text}>{`Open criteria · ${brief.open.length}`}</Text>
            {brief.open.map((line, i) => (
              <Text key={`${i}:${line}`} style={styles.muted}>{`☐ ${line}`}</Text>
            ))}
          </View>
        ) : (
          <Text style={styles.muted}>{t.acceptance.length ? "Every acceptance line is ticked." : "No acceptance lines."}</Text>
        )}
        {brief.screenshots.length ? (
          <View style={[styles.row, { flexWrap: "wrap", gap: 8 }]}>
            <Text style={styles.muted}>Screenshots from the agent</Text>
            {brief.screenshots.map((url, i) => (
              <Link key={url} url={url} text={`Screenshot ${i + 1}`} styles={styles} theme={theme} />
            ))}
          </View>
        ) : null}
      </View>
    </Section>
  );
}
