/**
 * The acceptance card of a task in review (04-ux.md, Review and close): what a person needs to decide
 * on the work, in one place. It only picks facts the existing reads already carry (task.view and
 * tasks.delivery); it computes no state of its own. What no read carries is `unknown`, never a
 * passing mark.
 */

export interface AcceptancePrInput {
  label: string;
  url: string;
  /** open, draft, merged or closed. */
  state: string;
  /** passing, failing, pending, waiting or none; "" when not read. */
  checks: string;
}

export interface AcceptanceInput {
  /** task.view: the run's own PR/MR, its PR/MRs in every repository, and merged work found for the card. */
  pr: { text: string; url: string } | null;
  prs?: { list: { pr: string; url: string; state: string; checks: string }[]; more?: number | undefined; unread?: string | undefined } | undefined;
  merged: { label: string; url: string }[];
  acceptance: { text: string; done: boolean }[];
  /** Texts an agent wrote for the person: its handoff and its latest message. */
  agentTexts: string[];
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
}

/** `ok`: a mark of success may be drawn; `bad`: a failure; `wait`: pending; `unknown`: nothing says. */
export type Tone = "ok" | "bad" | "wait" | "unknown";

export interface AcceptanceBrief {
  prs: AcceptancePrInput[];
  /** Why the list may lack PR/MRs: more than listed, or a repository that could not be read; "" when complete. */
  prsNote: string;
  ci: { tone: Tone; text: string };
  qa: { tone: Tone; text: string };
  /** Acceptance lines not ticked. */
  open: string[];
  next: { by: string; text: string };
  /** Image links an agent handed over; none when it handed none. */
  screenshots: string[];
}

/** Said when no read carries a next step: the same two answers the Result section offers. */
export const NEXT_FALLBACK = "read the agent's last message and the open acceptance lines, then accept the work or send it back";

const IMAGE_URL = /https:\/\/[^\s<>()"'\]]+?\.(?:png|jpe?g|gif|webp)(?:\?[^\s<>()"'\],;]*[^\s<>()"'\],;.])?(?=\.?(?:$|[\s<>()"'\],;#]))/gi;
/** Screenshots shown at most. */
export const SCREENSHOTS_SHOWN = 4;

/** https links to images in the texts an agent wrote, each once, in the order they appear. */
export function screenshotsIn(texts: string[]): string[] {
  const found: string[] = [];
  for (const text of texts) for (const url of text.match(IMAGE_URL) ?? []) if (!found.includes(url)) found.push(url);
  return found.slice(0, SCREENSHOTS_SHOWN);
}

const CI_TONE: Record<string, Tone> = { passing: "ok", failing: "bad", pending: "wait", waiting: "wait" };

function ciOf(delivery: AcceptanceInput["delivery"], prs: AcceptancePrInput[]): AcceptanceBrief["ci"] {
  const ci = stepCi(delivery);
  if (ci.tone !== "ok") return ci;
  // The step reads one PR/MR; an open one of the card that is not passing, or not read, keeps the line from being green.
  const other = prs.find((pr) => (pr.state === "open" || pr.state === "draft") && pr.checks !== "passing");
  if (!other) return ci;
  return other.checks === "failing"
    ? { tone: "bad", text: `${other.label} checks failing (the step above is for another PR/MR)` }
    : { tone: "unknown", text: `${other.label} checks ${other.checks || "not read"}; ${ci.text}` };
}

function stepCi(delivery: AcceptanceInput["delivery"]): AcceptanceBrief["ci"] {
  const step = delivery?.steps.find((s) => s.step === "CI");
  if (!step) return { tone: "unknown", text: "unknown: not read here" };
  // The step says "unknown" itself when this Mac has not read the checks; "none" is no checks run.
  if (step.state === "unknown") return { tone: "unknown", text: `unknown: ${step.fact}` };
  if (step.state === "none") return { tone: "unknown", text: "no checks ran: nothing says the tests pass" };
  return { tone: CI_TONE[step.state] ?? "unknown", text: step.fact || step.state };
}

function qaOf(delivery: AcceptanceInput["delivery"]): AcceptanceBrief["qa"] {
  const step = delivery?.steps.find((s) => s.step === "QA");
  if (!step) return { tone: "unknown", text: "unknown: not read here" };
  const cards = delivery?.qa_cards?.length ? `; QA cards: ${delivery.qa_cards.map((c) => `${c.label} ${c.status}`).join(", ")}` : "";
  const tone: Tone = step.state === "passed" ? "ok" : step.state === "failed" ? "bad" : "wait";
  // A QA that was never run is not a pass; "pending" says so in the step's own words.
  return { tone, text: `${step.state}: ${step.fact}${cards}` };
}

/** The card's confirmed PR/MRs: its run's, its own in every repository, and merged work tied to it. Mentions are not here. */
function prsOf(input: AcceptanceInput): AcceptancePrInput[] {
  const seen = new Set<string>();
  const out: AcceptancePrInput[] = [];
  const add = (pr: AcceptancePrInput) => {
    if (!pr.url || seen.has(pr.url)) return;
    seen.add(pr.url);
    out.push(pr);
  };
  for (const pr of input.prs?.list ?? []) {
    // A closed PR/MR is no work of the card, whichever read names it.
    if (pr.state === "closed") seen.add(pr.url);
    else add({ label: pr.pr, url: pr.url, state: pr.state, checks: pr.checks });
  }
  if (input.pr) add({ label: input.pr.text, url: input.pr.url, state: "", checks: "" });
  for (const pr of input.merged) add({ label: pr.label, url: pr.url, state: "merged", checks: "" });
  return out;
}

export function acceptanceBrief(input: AcceptanceInput): AcceptanceBrief {
  const delivery = input.delivery;
  const said = delivery && !delivery.error && delivery.next ? { by: delivery.next_by, text: delivery.next } : undefined;
  const next = said ?? (input.waitNext ? { by: "", text: input.waitNext } : { by: "", text: NEXT_FALLBACK });
  const prs = prsOf(input);
  return {
    prs,
    prsNote: [input.prs?.more ? `${input.prs.more} more PR/MRs not listed` : "", input.prs?.unread ? `not all could be read: ${input.prs.unread}` : ""].filter(Boolean).join("; "),
    ci: ciOf(delivery && !delivery.error ? delivery : undefined, prs),
    qa: qaOf(delivery && !delivery.error ? delivery : undefined),
    open: input.acceptance.filter((a) => !a.done).map((a) => a.text),
    next,
    screenshots: screenshotsIn(input.agentTexts),
  };
}
