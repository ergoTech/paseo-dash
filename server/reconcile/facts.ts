import type { Way } from "./ties.ts";

/**
 * What this Mac read about a card's work, kept in memory per card (server/reconcile/reconciler.ts):
 * its PR/MRs with how each is tied to the card, whether the card's scope moved since the merge, and,
 * for an app, which builds hold its changes. Every claim in it came from the forge, git or the plan's
 * history; what could not be read is in `unknown` or `limits`, never guessed.
 */

export type PrState = "open" | "draft" | "merged" | "closed";

export interface PrFact {
  url: string;
  label: string;
  state: PrState;
  title: string;
  base: string;
  head: string;
  headSha: string;
  mergeSha: string;
  mergedAt: string;
  createdAt: string;
  /** "none" also when every check was skipped or neutral: nothing ran that verifies the work. */
  checks: { state: "passing" | "failing" | "pending" | "waiting" | "none"; passed: number; failing: string[] } | null;
  review: string;
  merge: { state: "yes" | "no" | "unknown"; why: string };
  ways: Way[];
  /** Something names the card itself and nothing gives the PR/MR to another card (server/reconcile/ties.ts). */
  own: boolean;
  doubts: string[];
  /** Another card's work on a branch they share (server/reconcile/ties.ts). */
  theirs: boolean;
  /** Merged into another branch than the target one, naming the card in its title: work that may not be in. */
  elsewhere: boolean;
  /** The branch's tip when commits were pushed after the merge, "" when none were or it could not be told. */
  pushedAfter: string;
  /**
   * Set for a PR/MR of another repository than the card's project (spread.ts): tied to the card
   * already, never proof enough to close it, and merged into `target` of its own repository.
   */
  repo?: { target: string };
}

/** Ties by which a card names a PR/MR as part of its work, whether or not it is the card's alone. */
const NAMED: Way[] = ["run", "link", "branch", "id_in_branch", "closes_issue"];

/**
 * A PR/MR the card names as part of its work: every one of them must be merged and verified before the
 * card is complete, and a build covers the card only with all of them. An open one also counts when its
 * title names the card: a follow-up nobody linked is still work that is not in. So does a merged one
 * that names the card in its title and landed in another branch. A merged one that is another card's,
 * on a branch they share, is that card's to verify.
 */
export const named = (pr: Pick<PrFact, "own" | "ways" | "state" | "theirs" | "elsewhere" | "repo">): boolean =>
  Boolean(pr.repo && pr.state !== "closed") ||
  !(pr.state === "merged" && pr.theirs) &&
  (pr.own || pr.elsewhere || pr.ways.some((way) => NAMED.includes(way)) || ((pr.state === "open" || pr.state === "draft") && pr.ways.includes("id_in_title")));

/** Whether a merged PR/MR can be the card's work: merged after the card existed, or its own run's. */
export const mergedSince = (pr: Pick<PrFact, "ways" | "mergedAt">, created: string | undefined): boolean =>
  pr.ways.includes("run") || Date.parse(pr.mergedAt) > Date.parse(created ?? "");

/** The card as it stood when its work merged, from the plan's history (server/reconcile/history.ts). */
export interface Scope {
  /** The scope then (history.ts scopeOf), compared with the card as it is now; undefined when not read. */
  then?: string;
  /** Why it was not read; "" when it was. */
  unknown: string;
  /** What someone did to the card's status since the merge, "" when nothing a person would decide. */
  acted: string;
}

/** A build's state for one variant of an app card. */
export interface ApkFact {
  variant: string;
  environment: string;
  state: "available" | "awaited" | "unknown";
  why: string;
  build?: { sha: string; url: string; version: string };
}

/** An open PR/MR that names the card only in its description: a possible follow-up, never proof of anything. */
export interface Mention {
  url: string;
  label: string;
  draft: boolean;
  title: string;
}

/**
 * What a hold whose agent is gone reads beyond the rest (stopped.ts). It is kept apart on purpose: an
 * automatic closing reads the fields around it and never this, so nothing here can loosen or change
 * what the closing rule verifies.
 */
export interface GoneFacts {
  /**
   * Which stop this was read for (the run's last change of activity). A reading made while the agent
   * worked, or before it worked again, says nothing of this stop.
   */
  stop: string;
  /** What could not be read for it. */
  unknown: string[];
  /** Branches of the card's merges with commits pushed after their last one. */
  pushed: { label: string; branch: string; tip: string }[];
  /** The run branch's tip on origin when it is not known to be in the target branch, so it may carry unmerged work. */
  ahead?: { branch: string; tip: string };
  /**
   * Whether the stage build recorded on the card holds every merge of the card, follow-ups included;
   * `missing`, a merge it is not known to hold.
   */
  stage?: { sha: string; holds: "yes" | "no" | "unknown"; missing?: { label: string; sha: string } };
  /** An app card's builds compared with every merge of the card. */
  apks: ApkFact[];
}

export interface CardFacts {
  /** What the facts were read for (the card's links, its branch, the builds recorded): a change makes them old. */
  key: string;
  /** When this Mac read them, ISO. */
  at: string;
  trunk: string;
  prs: PrFact[];
  /** What could not be read now (a forge that did not answer): read again soon. */
  unknown: string[];
  /** Part of the card's work that is not read as things stand, and what to do about it: waiting does not help. */
  limits: { why: string; advice: string }[];
  scope: Scope;
  apks: ApkFact[];
  /** What the builds were compared for (the project's recorded builds, the card's variants): another value, compare again. */
  apksKey: string;
  /** The run the card was held by when this was read ("" for none): a reading of an earlier run is not this hold's. */
  run?: string;
  /** Open PR/MRs that name the card in their description only. */
  mentions?: Mention[];
  /** What was read only because the card's agent is gone; absent otherwise. */
  gone?: GoneFacts;
}

export const merged = (facts: CardFacts) => facts.prs.filter((pr) => pr.state === "merged");

/** Whether a merged PR/MR is in the branch work is merged into where it lives: the card's trunk, or its repository's. */
export const inTarget = (pr: Pick<PrFact, "base" | "repo">, trunk: string): boolean =>
  pr.repo ? !pr.repo.target || !pr.base || pr.base === pr.repo.target : Boolean(trunk) && pr.base === trunk;
