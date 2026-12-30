import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { ExternalLink, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { REVIEW_COVERAGE, readyReviewRpc } from "../shared/api.ts";
import { Button, Chip, isWebUrl, ItemRow, REFRESH_MS, Section, type Styles } from "./common.tsx";
import { useShow } from "./nav.ts";

type Theme = PluginScreenProps["theme"];
type Review = RpcOutput<typeof readyReviewRpc>;
type Card = Review["tasks"][number];
type Coverage = (typeof REVIEW_COVERAGE)[number];

const COVERAGE_TITLES: Record<Coverage, string> = {
  confirmed: "Confirmed",
  partial: "Partly covered",
  possible: "Possible match",
  none: "Nothing found",
};

const LEFT_TITLES: Record<Card["left"], string> = {
  accept: "left: accept it",
  qa: "left: QA",
  fix: "left: fix what QA failed",
  check: "left: check the work",
  compare: "left: compare",
  implementation: "left: implementation",
};

/** Cards one read lists, the most the contract allows. */
const CARDS = 50;

function PrLine({ pr, styles, theme }: { pr: { pr: string; url: string; state: string; tie?: string }; styles: Styles; theme: Theme }) {
  const text = `${pr.pr} ${pr.state}`;
  return (
    <View style={[styles.row, { flexWrap: "wrap", gap: 4 }]}>
      {isWebUrl(pr.url) ? (
        <ExternalLink href={pr.url}>
          <Text style={[styles.muted, { color: theme.colors.accent }]}>{text}</Text>
        </ExternalLink>
      ) : (
        <Text style={styles.muted}>{text}</Text>
      )}
      {pr.tie ? <Text style={[styles.muted, { flexShrink: 1 }]}>{pr.tie}</Text> : null}
    </View>
  );
}

/** A read of one card asks its forge now; it stands until the list it came from is read anew. */
function useCardRead(listed: Card) {
  const read = useRpc(readyReviewRpc);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<{ of: Card; card: Card }>();
  const card = fresh?.of === listed ? fresh.card : listed;
  const readNow = async () => {
    setBusy(true);
    try {
      const answer = await read({ task: card.id });
      const found = answer.tasks[0];
      if (found) setFresh({ of: listed, card: found });
      else toast.show(answer.error || answer.note);
    } catch (failure) {
      toast.error(`Could not read ${card.id}: ${String((failure as Error)?.message ?? failure)}`);
    } finally {
      setBusy(false);
    }
  };
  return { card, busy, readNow };
}

/** What a card's coverage rests on: evidence, its PR/MRs, related cards, open criteria, and when the forge was read. */
function CardEvidence({ card, busy, onRead, styles, theme }: { card: Card; busy: boolean; onRead: () => void; styles: Styles; theme: Theme }) {
  const show = useShow();
  const { done, total } = card.acceptance;
  return (
    <View style={{ gap: 4 }}>
      {card.evidence.map((line) => (
        <Text key={line} style={styles.muted}>{`• ${line}`}</Text>
      ))}
      {card.prs.map((pr) => (
        <PrLine key={pr.url} pr={pr} styles={styles} theme={theme} />
      ))}
      {card.related.map((related) => (
        <View key={related.id} style={{ gap: 2 }}>
          <ItemRow
            glyph={related.status === "done" ? "done" : "elsewhere"}
            title={related.title}
            note={[related.id, related.status, ...related.signals, related.matched ? `${related.matched} open line(s) alike` : ""].filter(Boolean).join(" · ")}
            onPress={() => show.task(related.id, { title: related.title })}
            theme={theme}
            styles={styles}
          />
          {related.prs.map((pr) => (
            <PrLine key={pr.url} pr={pr} styles={styles} theme={theme} />
          ))}
          {related.matches.map((match) => (
            <Text key={match.open} style={styles.muted}>{`Open here: ${match.open}\nTicked there: ${match.theirs}`}</Text>
          ))}
        </View>
      ))}
      {card.open.length ? <Text style={styles.muted}>{`Open criteria:\n${card.open.map((line) => `- ${line}`).join("\n")}`}</Text> : null}
      {total - done > card.open.length ? <Text style={styles.muted}>{`${total - done - card.open.length} more open on the task`}</Text> : null}
      {card.waits_for.length ? <Text style={styles.muted}>{`Waits for ${card.waits_for.join(", ")}`}</Text> : null}
      <Text style={styles.muted}>{card.read_at ? `PR/MRs read ${new Date(card.read_at).toLocaleString()}` : "PR/MRs not read yet"}</Text>
      <View style={[styles.row, { flexWrap: "wrap" }]}>
        <Button label={busy ? "Reading…" : "Read its PR/MR now"} ghost disabled={busy} onPress={onRead} styles={styles} />
      </View>
    </View>
  );
}

/** One card before a start: its coverage and next step always, its evidence on request. */
function ReviewCard({ card: listed, styles, theme }: { card: Card; styles: Styles; theme: Theme }) {
  const show = useShow();
  const [details, setDetails] = useState(false);
  const { card, busy, readNow } = useCardRead(listed);
  const { done, total } = card.acceptance;
  return (
    <View style={[styles.card, { gap: 4 }]}>
      <ItemRow
        glyph={card.coverage === "confirmed" ? "done" : card.coverage === "none" ? (card.waits_for.length ? "blocked" : "todo") : "needs_you"}
        title={card.title}
        note={[card.id, card.project, COVERAGE_TITLES[card.coverage], card.basis === "similar" ? "by text only" : "", LEFT_TITLES[card.left], total ? `${done}/${total} criteria` : "no criteria"].filter(Boolean).join(" · ")}
        onPress={() => show.task(card.id, { title: card.title })}
        theme={theme}
        styles={styles}
      />
      <Text style={styles.text}>{card.next}</Text>
      {card.incomplete.length ? <Text style={styles.error}>{`Incomplete data: ${card.incomplete.join("; ")}`}</Text> : null}
      {details ? <CardEvidence card={card} busy={busy} onRead={() => void readNow()} styles={styles} theme={theme} /> : null}
      <View style={[styles.row, { flexWrap: "wrap" }]}>
        <Button label={details ? "Hide evidence" : "Evidence"} accessibilityLabel={`${details ? "Hide" : "Show"} the evidence of ${card.id}`} ghost onPress={() => setDetails(!details)} styles={styles} />
      </View>
    </View>
  );
}

/** A card in review: its row, and on request what the plan knows of its work (read for this one card, asking its forge). */
function ReviewedRow({ task, title, note, tag, active, onOpen, styles, theme }: { task: string; title: string; note: string; tag?: string | undefined; active: boolean; onOpen: () => void; styles: Styles; theme: Theme }) {
  const read = useRpc(readyReviewRpc);
  const [details, setDetails] = useState(false);
  const query = useQuery({ queryKey: ["dashboard", "ready-review", "task", task], queryFn: () => read({ task }), enabled: details, staleTime: 60_000 });
  const listed = query.data?.tasks[0];
  return (
    <View style={{ gap: 4 }}>
      <View style={styles.row}>
        <View style={{ flex: 1 }}>
          <ItemRow glyph="review" space={tag} title={title} note={note} active={active} onPress={onOpen} theme={theme} styles={styles} />
        </View>
        <Button label={details ? "Hide evidence" : "Evidence"} accessibilityLabel={`${details ? "Hide" : "Show"} the evidence of ${task}`} ghost onPress={() => setDetails(!details)} styles={styles} />
      </View>
      {details && query.isPending ? <Text style={styles.muted}>Reading…</Text> : null}
      {details && query.isError ? <Text style={styles.error}>{`Could not read: ${String((query.error as Error)?.message ?? query.error)}`}</Text> : null}
      {details && query.data && !listed ? <Text style={styles.muted}>{query.data.error || query.data.note || "Nothing to show."}</Text> : null}
      {details && listed ? <ReviewedEvidence listed={listed} styles={styles} theme={theme} /> : null}
    </View>
  );
}

function ReviewedEvidence({ listed, styles, theme }: { listed: Card; styles: Styles; theme: Theme }) {
  const { card, busy, readNow } = useCardRead(listed);
  return (
    <View style={[styles.card, { gap: 4 }]}>
      <Text style={styles.text}>{card.next}</Text>
      {card.incomplete.length ? <Text style={styles.error}>{`Incomplete data: ${card.incomplete.join("; ")}`}</Text> : null}
      <CardEvidence card={card} busy={busy} onRead={() => void readNow()} styles={styles} theme={theme} />
    </View>
  );
}

/** A card of the overview's review list: its task, title, the PR/MR it waits on and since when. */
export interface InReview {
  task: string;
  title: string;
  pr: string;
  since: string;
}

/**
 * Live's one section for review and acceptance. The cards in review come first, each with its
 * evidence on request; under them "Before starting": per open card what covers it already and the
 * next step, and which tasks hold the most others back, read when asked. A card is listed once: one
 * Needs you lists is left out of the review list, and one the review list shows is left out of "Before starting". Read only: a row
 * opens the task, whose screen starts, accepts and sends back.
 */
export function ReviewSection({
  onMore, space,
  inReview,
  total,
  mark,
  asOf,
  listedAbove,
  tag,
  shows,
  onOpen,
  ago,
  styles,
  theme,
}: {
  space?: string;
  inReview: InReview[];
  /** The review count the overview gives; more than `inReview` when it lists only an excerpt. */
  total: number | undefined;
  /** Lists more of the cards in review. */
  onMore: () => void;
  /** A card's sync trouble, "" without one. */
  mark: (task: string) => string;
  /** When the list was read, if it is not current; "" when it is. */
  asOf: string;
  /** Cards Needs you lists above: not listed again here. */
  listedAbove: ReadonlySet<string>;
  tag: (task: string) => string | undefined;
  shows: (task: string) => boolean;
  onOpen: (task: string, title: string) => void;
  ago: (iso: string) => string;
  styles: Styles;
  theme: Theme;
}) {
  const read = useRpc(readyReviewRpc);
  const show = useShow();
  const [open, setOpen] = useState(false);
  const [project, setProject] = useState("");
  const [coverage, setCoverage] = useState<Coverage | "">("");
  const query = useQuery({
    queryKey: ["dashboard", "ready-review", space ?? "", project],
    queryFn: () => read({ space: space || undefined, project: project || undefined, limit: CARDS }),
    enabled: open,
    refetchInterval: REFRESH_MS,
  });
  const rows = inReview.filter((row) => !listedAbove.has(row.task));
  // Only the review list's own cards are left out of "Before starting": a card Needs you lists keeps its coverage here.
  const here = new Set(rows.map((row) => row.task));
  const r = query.data;
  const unseen = r?.tasks.filter((card) => !here.has(card.id)) ?? [];
  const cards = unseen.filter((card) => !coverage || card.coverage === coverage);
  const dropped = (r?.tasks.length ?? 0) - unseen.length;
  return (
    <Section title={`Review · ${total ?? "–"}`} styles={styles}>
      {total === 0 ? <Text style={styles.muted}>{asOf ? `Nothing waited in review at ${asOf}.` : "Nothing waits in review."}</Text> : null}
      {rows.map((row) => (
        <ReviewedRow
          key={row.task}
          task={row.task}
          title={row.title}
          note={[row.pr, row.since ? `in review ${ago(row.since)}` : "", mark(row.task)].filter(Boolean).join(" · ")}
          tag={tag(row.task)}
          active={shows(row.task)}
          onOpen={() => onOpen(row.task, row.title)}
          styles={styles}
          theme={theme}
        />
      ))}
      {total !== undefined && total > inReview.length ? <Button label={`Show more in review (${total - inReview.length} left)`} ghost onPress={onMore} styles={styles} /> : null}
      {inReview.length > rows.length ? <Text style={styles.muted}>{`${inReview.length - rows.length} more are in Needs you above.`}</Text> : null}
      <View style={[styles.row, { justifyContent: "space-between" }]}>
        <Text style={styles.text}>Before starting</Text>
        <Button label={open ? "Hide" : "Review"} accessibilityLabel={open ? "Hide the review" : "Review the open cards before starting"} ghost onPress={() => setOpen(!open)} styles={styles} />
      </View>
      {!open ? <Text style={styles.muted}>What is covered already, what is left, and which task holds the others back. Changes nothing.</Text> : null}
      {open && query.isPending ? <Text style={styles.muted}>Reading…</Text> : null}
      {open && query.isError ? <Text style={styles.error}>{`Could not read the review: ${String((query.error as Error)?.message ?? query.error)}`}</Text> : null}
      {open && r ? (
        <View style={{ gap: 8 }}>
          {r.error ? <Text style={styles.error}>{r.error}</Text> : null}
          {r.projects.length > 1 || project ? (
            <View style={[styles.row, { flexWrap: "wrap" }]}>
              <Chip label="All projects" active={!project} onPress={() => setProject("")} styles={styles} />
              {(r.projects.length ? r.projects : [project]).map((key) => (
                <Chip key={key} label={key} active={project === key} onPress={() => setProject(key)} styles={styles} />
              ))}
            </View>
          ) : null}
          <Text style={styles.muted}>{r.note}</Text>
          {r.roots.length ? <Text style={styles.text}>Holding other cards back:</Text> : null}
          {r.roots.map((root) => (
            <ItemRow
              key={root.id}
              glyph="blocked"
              title={`${root.title} · holds ${root.blocks}`}
              note={[root.id, root.status, root.next].filter(Boolean).join(" · ")}
              onPress={root.status === "missing" ? undefined : () => show.task(root.id, { title: root.title })}
              theme={theme}
              styles={styles}
            />
          ))}
          {r.roots_total > r.roots.length ? <Text style={styles.muted}>{`${r.roots_total - r.roots.length} more tasks hold others back`}</Text> : null}
          <View style={[styles.row, { flexWrap: "wrap" }]}>
            {/* The chosen filter stays listed at zero, so it can always be cleared. */}
            {REVIEW_COVERAGE.filter((key) => (r.counts[key] ?? 0) > 0 || key === coverage).map((key) => (
              <Chip key={key} label={`${COVERAGE_TITLES[key]} · ${r.counts[key] ?? 0}`} active={coverage === key} onPress={() => setCoverage(coverage === key ? "" : key)} styles={styles} />
            ))}
          </View>
          {dropped > 0 ? <Text style={styles.muted}>{`${dropped} card${dropped === 1 ? " is" : "s are"} listed above already.`}</Text> : null}
          {coverage && !cards.length ? <Text style={styles.muted}>None of the listed cards: clear the filter, or narrow by project.</Text> : null}
          {cards.map((card) => (
            <ReviewCard key={card.id} card={card} styles={styles} theme={theme} />
          ))}
          {r.total > r.tasks.length ? <Text style={styles.muted}>{`The first ${r.tasks.length} of ${r.total} cards, covered ones first: narrow by project for the rest.`}</Text> : null}
        </View>
      ) : null}
    </Section>
  );
}
