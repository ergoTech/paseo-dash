/**
 * The one decision on a task in review (04-ux.md, Review and close): each acceptance line with where
 * its mark comes from, each kind of evidence apart (the agent's word, checks, review, merge, QA,
 * build, publication) and one recommendation. It only reads facts task.view, tasks.delivery and
 * ui.task-result already carry. What no read carries, only partly carries or carries for another
 * revision is said so and never drawn as a pass. The recommendation changes no closing rule
 * (server/reconcile/verdict.ts): the person accepts or returns.
 */

export interface AcceptancePrInput {
  label: string;
  url: string;
  /** open, draft, merged or closed; "" when not known. */
  state: string;
  /** passing, failing, pending, waiting or none; "" when not read. */
  checks: string;
  /** The commit the reading is of; "" when not read. */
  sha: string;
  review: string;
  mergedAt: string;
  /** Kept from an earlier reading: its repository is not read now, so nothing of it passes. */
  cached?: boolean;
}

export interface AcceptanceInput {
  /** task.view: the run's own PR/MR, its PR/MRs in every repository, and merged work found for the card. */
  pr: { text: string; url: string } | null;
  prs?: { list: { pr: string; url: string; state: string; checks: string }[]; more?: number | undefined; unread?: string | undefined } | undefined;
  merged: { label: string; url: string }[];
  acceptance: { text: string; done: boolean }[];
  /** task.view: the lines the run's agent reported done, with the commit it was at ("" when unknown). */
  claims?: { line: string; at: string; sha: string }[] | undefined;
  handoff?: { text: string; at: string; revision?: string | undefined } | null | undefined;
  lastMessage?: string | undefined;
  /** The one next step the task view already says for a run (`wait.next`). */
  waitNext?: string | undefined;
  /** tasks.delivery as read; undefined while it is not read or the task has none. */
  delivery?:
    | {
        steps: { step: string; state: string; fact: string }[];
        next: string;
        next_by: string;
        qa_cards?: { label: string; status: string; url: string }[] | undefined;
        error?: string | undefined;
      }
    | undefined;
  /** ui.task-result as read; undefined while it is not read or the task has no PR/MR. */
  result?:
    | {
        revisions?: { pr: string; url: string; sha: string; state: string; checks: string; review: string; merged_at: string; cached?: boolean | undefined }[] | undefined;
        no_checks_ok?: boolean | undefined;
        qa?: { expected: boolean; at: string } | undefined;
        unread?: string | undefined;
        /** The card's cross-repository reading is an older one. */
        stale?: boolean | undefined;
        error?: string | undefined;
      }
    | undefined;
  /** The task has delivery facts to show (task.view), so a missing or failed delivery read hides some. */
  deliveryExpected?: boolean;
  /** The last delivery read failed and `delivery` is an older one. */
  deliveryStale?: boolean;
  /** The last read of the forge failed, or one is under way, and `result` is an older one. */
  resultStale?: boolean;
}

/** `ok`: a mark of success may be drawn; `bad`: a failure; `wait`: pending; `unknown`: nothing says, or not for this revision; `info`: said, proves nothing. */
export type Tone = "ok" | "bad" | "wait" | "unknown" | "info";

export interface Evidence {
  name: string;
  tone: Tone;
  text: string;
  /** Where the fact comes from. */
  source: string;
}

export interface Criterion {
  text: string;
  done: boolean;
  tone: Tone;
  source: string;
}

export interface AcceptanceBrief {
  verdict: { kind: "accept" | "check" | "return"; text: string; reasons: string[] };
  criteria: Criterion[];
  evidence: Evidence[];
  prs: AcceptancePrInput[];
  /** Why the list may lack PR/MRs: more than listed, or a repository that could not be read; "" when complete. */
  prsNote: string;
  /** The revisions under review, "#7 at 1a2b3c4", for feedback; "" when none was read. */
  revision: string;
  next: { by: string; text: string };
  /** Image links an agent handed over, each with the commit it was written at ("" when not recorded). */
  screenshots: { url: string; revision: string }[];
}

/** Said when no read carries a next step: the same two answers the section offers. */
export const NEXT_FALLBACK = "read the agent's last message and the open acceptance lines, then accept the work or return it";

const IMAGE_URL = /https:\/\/[^\s<>()"'\]]+?\.(?:png|jpe?g|gif|webp)(?:\?[^\s<>()"'\],;]*[^\s<>()"'\],;.])?(?=\.?(?:$|[\s<>()"'\],;#]))/gi;
/** Screenshots shown at most. */
export const SCREENSHOTS_SHOWN = 4;

/** https links to images in the texts an agent wrote, each once, in the order they appear. */
export function screenshotsIn(texts: string[]): string[] {
  const found: string[] = [];
  for (const text of texts) for (const url of text.match(IMAGE_URL) ?? []) if (!found.includes(url)) found.push(url);
  return found.slice(0, SCREENSHOTS_SHOWN);
}

export const short = (sha: string) => sha.slice(0, 7);

const open = (pr: AcceptancePrInput) => pr.state === "open" || pr.state === "draft";

/** The card's confirmed PR/MRs: its run's, its own in every repository, and merged work tied to it. Mentions are not here. */
function prsOf(input: AcceptanceInput): AcceptancePrInput[] {
  const read = new Map((input.result?.revisions ?? []).map((r) => [r.url, r]));
  const seen = new Set<string>();
  const out: AcceptancePrInput[] = [];
  const add = (label: string, url: string, state: string, checks: string) => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    const r = read.get(url);
    const now = r?.state || state;
    // A closed PR/MR is no work of the card, whichever read names it.
    if (now === "closed") return;
    out.push({ label, url, state: now, checks: r?.checks || checks, sha: r?.sha ?? "", review: r?.review ?? "", mergedAt: r?.merged_at ?? "", ...(r?.cached ? { cached: true } : {}) });
  };
  for (const pr of input.prs?.list ?? []) add(pr.pr, pr.url, pr.state, pr.checks);
  if (input.pr) add(read.get(input.pr.url)?.pr || input.pr.text, input.pr.url, "", "");
  for (const pr of input.merged) add(pr.label, pr.url, "merged", "");
  for (const r of input.result?.revisions ?? []) add(r.pr, r.url, r.state, r.checks);
  return out;
}

/** Whether something made at `sha` is still about the revisions under review; undefined when it cannot be told. */
function current(sha: string, prs: AcceptancePrInput[]): boolean | undefined {
  const heads = prs.filter((pr) => !pr.cached).map((pr) => pr.sha).filter(Boolean);
  if (!sha || !heads.length) return undefined;
  if (heads.includes(sha)) return true;
  // A head not read may be the one.
  return heads.length === prs.length ? false : undefined;
}

/** Whether what the forge said may be older than this screen: nothing of it passes then. */
const staleForge = (input: AcceptanceInput) => Boolean(input.resultStale || input.result?.error || input.result?.stale);

function atRevision(sha: string, prs: AcceptancePrInput[], stale: boolean): { text: string; superseded: boolean } {
  if (!sha) return { text: "revision not recorded", superseded: false };
  if (stale) return { text: `at ${short(sha)}; the current revision is not confirmed`, superseded: false };
  const is = current(sha, prs);
  if (is === false) return { text: `at ${short(sha)}, which is no PR/MR's current revision (superseded, or not pushed)`, superseded: true };
  if (!is) return { text: `at ${short(sha)}; the current revision is not read`, superseded: false };
  const of = prs.filter((pr) => !pr.cached && pr.sha === sha).map((pr) => pr.label);
  return { text: `at ${short(sha)}, the current revision of ${of.join(", ")}${prs.length > of.length ? " (says nothing of the other PR/MRs)" : ""}`, superseded: false };
}

function criteriaOf(input: AcceptanceInput, prs: AcceptancePrInput[]): { criteria: Criterion[]; superseded: number } {
  let superseded = 0;
  const criteria = input.acceptance.map(({ text, done }): Criterion => {
    const claim = input.claims?.find((c) => c.line === text);
    if (!done) return { text, done, tone: "wait", source: claim ? "open: unticked after the agent reported it" : "not ticked" };
    if (!claim) return { text, done, tone: "info", source: "ticked in the plan; who ticked it and at which revision is not recorded here" };
    const at = atRevision(claim.sha, prs, staleForge(input));
    if (at.superseded) superseded += 1;
    return { text, done, tone: at.superseded ? "unknown" : "info", source: `the agent's assertion, ${at.text}` };
  });
  return { criteria, superseded };
}

/** The worst of several tones: one failure, else one unknown, else one pending, else one that proves nothing. */
function worst(tones: Tone[]): Tone {
  return (["bad", "unknown", "wait", "info"] as const).find((tone) => tones.includes(tone)) ?? "ok";
}

const FORGE = "the forge, read for this screen";
const forgeSource = (prs: AcceptancePrInput[]) => (prs.some((pr) => pr.cached) ? `${FORGE}; cached entries are an earlier reading` : FORGE);
/** A cached entry proves nothing; a failure it recorded stays in view. */
const asOf = (pr: AcceptancePrInput, tone: Tone): Tone => (pr.cached && (tone === "ok" || tone === "info") ? "unknown" : tone);
const cachedMark = (pr: AcceptancePrInput) => (pr.cached ? " (cached, its repository is not read now)" : "");

function agentOf(input: AcceptanceInput, prs: AcceptancePrInput[]): Evidence {
  const name = "Agent";
  const handoff = input.handoff?.text ? input.handoff : undefined;
  if (handoff) {
    const at = atRevision(handoff.revision ?? "", prs, staleForge(input));
    return { name, tone: at.superseded ? "unknown" : "info", text: `handoff left, ${at.text}`, source: "the agent's own words, not a check" };
  }
  if (input.lastMessage) return { name, tone: "info", text: "a last message, no handoff", source: "the agent's own words, not a check" };
  return { name, tone: "unknown", text: "no handoff or message", source: "none" };
}

const CHECK_TONE: Record<string, Tone> = { passing: "ok", failing: "bad", pending: "wait", waiting: "wait" };

function checksOf(input: AcceptanceInput, prs: AcceptancePrInput[]): Evidence {
  const name = "Checks";
  const allowed = Boolean(input.result?.no_checks_ok);
  const read = prs.filter((pr) => pr.checks);
  if (!read.length) {
    const step = input.delivery?.steps.find((s) => s.step === "CI");
    if (!step) return { name, tone: "unknown", text: "unknown: not read here", source: "none" };
    if (step.state === "unknown") return { name, tone: "unknown", text: `unknown: ${step.fact}`, source: "none" };
    if (step.state === "none") return { name, tone: "unknown", text: "no checks ran: nothing says the tests pass", source: "this Mac's last reading of the forge" };
    return { name, tone: CHECK_TONE[step.state] ?? "unknown", text: step.fact || step.state, source: "this Mac's last reading of the forge; its revision is not recorded" };
  }
  const tones = prs.map((pr) => asOf(pr, pr.checks === "none" ? (allowed ? "info" : "unknown") : (CHECK_TONE[pr.checks] ?? "unknown")));
  const text = prs
    .map((pr) => `${pr.label} ${pr.checks === "none" ? (allowed ? "no checks ran (this project's rule accepts that; CI verified nothing)" : "no checks ran: nothing says the tests pass") : pr.checks ? `checks ${pr.checks}` : "checks not read"}${pr.sha ? ` at ${short(pr.sha)}` : ""}${cachedMark(pr)}`)
    .join("; ");
  return { name, tone: worst(tones), text, source: forgeSource(prs) };
}

function reviewOf(prs: AcceptancePrInput[]): Evidence {
  const name = "Review";
  if (!prs.length) return { name, tone: "unknown", text: "no PR/MR to review", source: "none" };
  const tones = prs.map((pr) => asOf(pr, pr.review === "approved" ? "ok" : pr.review === "changes requested" ? "bad" : "unknown"));
  return { name, tone: worst(tones), text: prs.map((pr) => `${pr.label} ${pr.review || "no review decision read"}${cachedMark(pr)}`).join("; "), source: forgeSource(prs) };
}

/** PR/MRs of the card closed without a merge: part of the work may be missing (the closing rule holds it too). */
function closedOf(input: AcceptanceInput): string[] {
  const closed = new Map<string, string>();
  for (const pr of input.prs?.list ?? []) if (pr.state === "closed") closed.set(pr.url, pr.pr);
  for (const r of input.result?.revisions ?? []) {
    if (r.state === "closed") closed.set(r.url, r.pr);
    else closed.delete(r.url);
  }
  return [...closed.values()];
}

function mergeOf(input: AcceptanceInput, prs: AcceptancePrInput[], note: string): Evidence {
  const name = "Merge";
  const closed = closedOf(input);
  const dropped = closed.length ? `; closed without a merge: ${closed.join(", ")}` : "";
  if (!prs.length) return { name, tone: "unknown", text: `no PR/MR is known for this card${dropped}${note ? `; ${note}` : ""}`, source: "none" };
  const merged = prs.filter((pr) => pr.state === "merged").length;
  const text = `${merged} of ${prs.length} merged: ${prs.map((pr) => `${pr.label} ${pr.state || "state not read"}${cachedMark(pr)}`).join("; ")}${dropped}${note ? `; ${note}` : ""}`;
  const tone: Tone = note || closed.length || prs.some((pr) => !pr.state || pr.cached) ? "unknown" : merged === prs.length ? "ok" : "wait";
  return { name, tone, text, source: input.result?.revisions ? forgeSource(prs) : "the plan and this Mac's last reading" };
}

const UNSETTLED_BAD = ["failed", "blocked", "skipped"];
const UNSETTLED = ["open", "unread", "unclear", "reported"];

function qaOf(input: AcceptanceInput, prs: AcceptancePrInput[]): Evidence {
  const name = "QA";
  const source = "recorded on the task (update_task); Paseo Dash runs no test";
  const step = input.delivery?.steps.find((s) => s.step === "QA");
  const expected = input.result?.qa?.expected;
  if (!step) return expected === false ? { name, tone: "info", text: "no QA is recorded for this card", source: "none" } : { name, tone: "unknown", text: "unknown: not read here", source: "none" };
  const cards = input.delivery?.qa_cards ?? [];
  const failed = cards.filter((c) => UNSETTLED_BAD.includes(c.status));
  const pending = cards.filter((c) => UNSETTLED.includes(c.status));
  const listed = cards.length ? `; QA cards: ${cards.map((c) => `${c.label} ${c.status}${UNSETTLED_BAD.includes(c.status) ? ", no retest recorded" : ""}`).join(", ")}` : "";
  const text = `${step.state}: ${step.fact}${listed}`;
  if (step.state === "failed" || failed.length) return { name, tone: "bad", text, source };
  if (step.state === "passed") {
    const at = Date.parse(input.result?.qa?.at ?? "");
    const later = prs.find((pr) => Date.parse(pr.mergedAt) > at);
    if (later) return { name, tone: "unknown", text: `${text}; stale: recorded before ${later.label} merged`, source };
    // A cached reading may not show a merge made since the result was recorded.
    if (prs.length && (staleForge(input) || prs.some((pr) => pr.cached))) return { name, tone: "unknown", text: `${text}; stale: a later merge may not be read`, source };
    return { name, tone: pending.length ? "unknown" : "ok", text, source };
  }
  return { name, tone: expected === false ? "info" : "wait", text: expected === false ? `no QA is recorded for this card (${step.fact})` : text, source };
}

function buildsOf(input: AcceptanceInput): Evidence[] {
  const steps = input.delivery?.steps ?? [];
  const apks = steps.filter((s) => s.step.startsWith("APK "));
  if (apks.length) {
    return apks.map((s) => ({
      name: `Build ${s.step.slice(4)}`,
      tone: s.state === "available" ? "ok" : s.state === "awaited" ? "wait" : "unknown",
      text: s.fact,
      source: "the recorded build, compared by git",
    }));
  }
  const stage = steps.find((s) => s.step === "Stage");
  // Nothing recorded is said and blocks nothing; a recorded build that lacks the merge is stale.
  if (!stage || stage.state === "unknown") return [{ name: "Build", tone: "info", text: "no build is recorded", source: "none" }];
  return [{ name: "Build", tone: stage.state === "holds the merge" ? "ok" : "unknown", text: `${stage.state === "older than the merge" ? "stale, " : ""}${stage.state}: ${stage.fact}`, source: "the recorded stage build, compared by git" }];
}

function publicationOf(input: AcceptanceInput): Evidence {
  const name = "Publication";
  const play = input.delivery?.steps.find((s) => s.step === "Google Play");
  if (!play) return { name, tone: "info", text: "nothing records a publication for this card", source: "none" };
  return { name, tone: play.state === "published" ? "ok" : play.state === "submitted" ? "wait" : "info", text: `${play.state}: ${play.fact}`, source: "recorded on the task" };
}

export function acceptanceBrief(input: AcceptanceInput): AcceptanceBrief {
  const read = { ...input, delivery: input.delivery?.error ? undefined : input.delivery };
  const delivery = read.delivery;
  const said = delivery?.next ? { by: delivery.next_by, text: delivery.next } : undefined;
  const next = said ?? (input.waitNext ? { by: "", text: input.waitNext } : { by: "", text: NEXT_FALLBACK });
  const prs = prsOf(read);
  const unread = input.result?.unread || input.prs?.unread;
  const prsNote = [input.prs?.more ? `${input.prs.more} more PR/MRs not listed` : "", unread ? `not all could be read: ${unread}` : ""].filter(Boolean).join("; ");
  const { criteria, superseded } = criteriaOf(read, prs);
  const agent = agentOf(read, prs);
  const checks = checksOf(read, prs);
  const review = reviewOf(prs);
  const merge = mergeOf(read, prs, prsNote);
  const qa = qaOf(read, prs);
  const builds = buildsOf(read);
  const stale = staleForge(input);
  // What an older or failed forge read said is kept in view, and passes nothing.
  const forge = [checks, review, merge].map((e): Evidence => {
    if (!stale || e.source === "none") return e;
    const tone = e.tone === "ok" || e.tone === "info" ? "unknown" : e.tone;
    return { ...e, tone, text: `${e.text}; stale: not read afresh`, source: "an earlier reading of the forge" };
  });
  // A delivery read that was expected and is missing or old says nothing of QA, builds or publication.
  const lost = Boolean(input.deliveryExpected && (!delivery || input.deliveryStale));
  const delivered = [qa, ...builds, publicationOf(read)].map((e): Evidence => {
    // A build was compared with the merges that were known; a cached reading may miss one.
    if (!lost && (stale || prs.some((pr) => pr.cached)) && prs.length && e.tone === "ok" && e.name.startsWith("Build")) return { ...e, tone: "unknown", text: `${e.text}; stale: a later merge may not be read` };
    if (!lost) return e;
    if (!delivery) return { name: e.name, tone: "unknown", text: "unknown: the delivery facts could not be read", source: "none" };
    return e.tone === "ok" || e.tone === "info" ? { ...e, tone: "unknown", text: `${e.text}; stale: the latest delivery read failed` } : e;
  });
  const evidence = [agent, ...forge, ...delivered];

  const bad = evidence.filter((e) => e.tone === "bad").map((e) => `${e.name}: ${e.text}`);
  const unticked = criteria.filter((c) => !c.done).length;
  const reasons = [
    unticked ? `${unticked} acceptance line${unticked === 1 ? " is" : "s are"} not ticked` : "",
    superseded ? `${superseded} line${superseded === 1 ? " was" : "s were"} reported done at a superseded revision` : "",
    agent.tone === "unknown" && agent.source !== "none" ? "the handoff is about a superseded revision" : "",
    // A missing review decision is shown, and asks nothing: the closing rule asks for none.
    ...forge.filter((e) => e.name !== "Review" && (e.tone === "unknown" || e.tone === "wait")).map((e) => `${e.name}: ${e.text}`),
    lost ? "the delivery facts could not be read, or are old" : "",
    ...delivered.filter((e) => e.name !== "Publication").filter((e) => e.tone === "unknown" || e.tone === "wait").map((e) => `${e.name}: ${e.text}`),
    stale ? "the forge was not read afresh: Refresh before accepting" : "",
  ].filter(Boolean);
  const verdict: AcceptanceBrief["verdict"] = bad.length
    ? { kind: "return", text: "Return it: something failed", reasons: [...bad, ...reasons] }
    : reasons.length
      ? { kind: "check", text: "Check before accepting: not everything is shown to hold", reasons }
      : { kind: "accept", text: "Ready to accept: nothing known stands against it", reasons: [] };

  const screenshots: AcceptanceBrief["screenshots"] = [];
  for (const [text, revision] of [[input.handoff?.text ?? "", input.handoff?.revision ?? ""], [input.lastMessage ?? "", ""]] as const) {
    for (const url of screenshotsIn([text])) if (!screenshots.some((s) => s.url === url)) screenshots.push({ url, revision });
  }
  const revision = prs
    .filter((pr) => pr.sha)
    .map((pr) => `${pr.label} at ${short(pr.sha)}${stale || pr.cached ? " (cached)" : ""}`)
    .join(", ")
    .slice(0, 400);
  return { verdict, criteria, evidence, prs, prsNote, revision, next, screenshots: screenshots.slice(0, SCREENSHOTS_SHOWN) };
}
