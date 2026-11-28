import { type CardPr, type CardPrReading, offTarget } from "../tracker/card-prs.ts";
import { prKey } from "../tracker/forge.ts";
import type { CardFacts, PrFact } from "./facts.ts";

/**
 * A card's facts with its PR/MRs of other repositories (tracker/card-prs.ts) beside those of its own
 * project, so every judgement of the card (closing, a hold whose agent is gone, delivery) weighs them
 * all. One of another repository is the card's work as it was tied, and never proof enough to close it;
 * what could not be read there is unknown, so nothing closes on it. The card's own project stays with
 * its own reading, which a copy read elsewhere never stands in for; only what that reading does not
 * look for, a sub-agent's branch there, is added.
 */

export const NOT_READ = "its PR/MRs in the space's repositories are not read yet";

function fact(pr: CardPr, all: readonly CardPr[]): PrFact {
  const { url, name, state, title, base, head, headSha, mergeSha, mergedAt, createdAt, checks, review, merge, ways } = pr;
  // One carried into the target branch since counts as merged there: no branch is named against it.
  const target = state === "merged" && !offTarget(pr, all) ? "" : pr.target;
  return { url, label: name, state, title, base, head, headSha, mergeSha, mergedAt, createdAt, checks, review, merge, ways: [...ways], own: false, doubts: [], theirs: false, elsewhere: false, pushedAfter: "", repo: { target } };
}

export function spread(facts: CardFacts, reading: CardPrReading | undefined): CardFacts {
  if (!reading) return { ...facts, unknown: [...facts.unknown, NOT_READ] };
  const known = new Set(facts.prs.map((pr) => prKey(pr.url)));
  const elsewhere = (pr: CardPr) => !pr.home || pr.ways.every((way) => way === "sub_agent");
  const others = reading.prs.filter((pr) => elsewhere(pr) && !known.has(prKey(pr.url))).map((pr) => fact(pr, reading.prs));
  const limits = reading.blind.map((why) => ({ why, advice: "check it yourself" }));
  return { ...facts, prs: [...facts.prs, ...others], unknown: [...facts.unknown, ...reading.unread], limits: [...facts.limits, ...limits] };
}
