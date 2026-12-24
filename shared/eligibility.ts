import { z } from "zod";

/**
 * Why a task does not simply start (04-ux.md, Eligibility), apart from the section a list puts it in.
 * One list of codes for the board, start_candidates and start_check, so they cannot name one fact two
 * ways. No reason is not a yes: git, the forge and Paseo's lists are asked by the start check only.
 */

/**
 * - dependency: it waits for another task;
 * - local: a start from this Mac would be refused;
 * - manual: nothing takes it on its own; a start of this one task by itself still goes;
 * - automatic: this Mac holds every automatic start for now, whatever the task.
 */
export const ELIGIBILITY_KINDS = ["dependency", "local", "manual", "automatic"] as const;
export type EligibilityKind = (typeof ELIGIBILITY_KINDS)[number];

/** In the order they are said: the first one is what a single-reason view shows. */
export const ELIGIBILITY_CODES = [
  "outside_chat",
  "dependencies",
  "human_label",
  "merged",
  "requirement",
  "open_question",
  "manual_only",
  "unheld",
  "no_project",
  "unlisted_project",
  "not_mapped",
  "usage_limit",
  "usage_floor",
  /** Only of a start check: refused for what only git, the forge or Paseo's lists show. */
  "preflight",
] as const;
export type EligibilityCode = (typeof ELIGIBILITY_CODES)[number];

export const eligibilityReason = z.object({
  code: z.enum(ELIGIBILITY_CODES),
  kind: z.enum(ELIGIBILITY_KINDS),
  reason: z.string(),
  next: z.string(),
});
export type EligibilityReason = z.output<typeof eligibilityReason>;

/** How a card names each kind, so the four never read as one "blocked". */
export const ELIGIBILITY_TITLE: Record<EligibilityKind, string> = {
  dependency: "Waits",
  local: "Cannot start on this Mac",
  manual: "Starts only when asked",
  automatic: "Automatic starts on hold",
};

/** What a card of a waiting task says when nothing recorded stops it. */
export const NOT_CHECKED_TEXT = "Start not checked yet: Start runs the check.";
