import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { ExternalLink } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { type AcceptanceBrief, short, type Tone } from "../shared/acceptance.ts";
import { isWebUrl, type Styles } from "./common.tsx";

type Theme = PluginScreenProps["theme"];

const MARK: Record<Tone, string> = { ok: "✓", bad: "✗", wait: "…", unknown: "?", info: "·" };

/**
 * The top of the Decision section (shared/acceptance.ts): the recommendation, each acceptance line
 * with its source, each kind of evidence apart, and what the agent handed over to look at.
 */
export function DecisionSummary({ brief, styles, theme }: { brief: AcceptanceBrief; styles: Styles; theme: Theme }) {
  const tone = (state: Tone) =>
    state === "bad" ? styles.error : state === "unknown" ? [styles.muted, { color: theme.colors.statusWarning }] : state === "info" ? styles.muted : styles.text;
  return (
    <View style={[styles.card, { gap: 6 }]}>
      <Text accessibilityRole="header" style={brief.verdict.kind === "return" ? styles.error : styles.heading}>
        {brief.verdict.text}
      </Text>
      {brief.verdict.reasons.map((reason, i) => (
        <Text key={`${i}:${reason}`} style={styles.muted}>{`– ${reason}`}</Text>
      ))}
      <Text style={styles.text}>{`Next${brief.next.by ? ` · ${brief.next.by}` : ""}: ${brief.next.text}`}</Text>
      <Text style={styles.text}>{brief.criteria.length ? `Criteria · ${brief.criteria.filter((c) => c.done).length}/${brief.criteria.length} ticked` : "No acceptance lines."}</Text>
      {brief.criteria.map((c, i) => (
        <View key={`${i}:${c.text}`}>
          <Text style={styles.text}>{`${c.done ? "☑" : "☐"} ${c.text}`}</Text>
          <Text style={tone(c.tone)}>{c.source}</Text>
        </View>
      ))}
      <Text style={styles.text}>Evidence</Text>
      {brief.evidence.map((e) => (
        <View key={e.name}>
          <Text style={tone(e.tone)}>{`${MARK[e.tone]} ${e.name}: ${e.text}`}</Text>
          {e.source !== "none" ? <Text style={styles.muted}>{`Source: ${e.source}`}</Text> : null}
        </View>
      ))}
      {brief.screenshots.length ? (
        <View style={{ gap: 2 }}>
          <Text style={styles.muted}>Screenshots from the agent</Text>
          {brief.screenshots.map(({ url, revision }, i) => {
            const label = `Screenshot ${i + 1} · ${revision ? `written at ${short(revision)}` : "revision not recorded"}`;
            return isWebUrl(url) ? (
              <ExternalLink key={url} href={url}>
                <Text style={[styles.text, { color: theme.colors.accent }]}>{label}</Text>
              </ExternalLink>
            ) : (
              <Text key={url} style={styles.muted}>
                {label}
              </Text>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}
