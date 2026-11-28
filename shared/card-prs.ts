import { z } from "zod";

/**
 * A card's PR/MRs in every repository its work reaches (03-model.md, PR/MRs across repositories), as
 * `tasks.get`, `tasks.result` and the task screen show them.
 */

/** PR/MRs one read lists; the rest are counted in `more`. */
export const CARD_PRS_LISTED = 12;

export const cardPrRow = z.object({
  /** "!12" in the card's own repository, else with the repository's path: "acme/gateway!6". */
  pr: z.string(),
  url: z.string(),
  /** open, draft, merged or closed. */
  state: z.string(),
  /** passing, failing, pending, waiting or none; "" when not read. */
  checks: z.string(),
});
export type CardPrRow = z.output<typeof cardPrRow>;

export const cardPrs = z.object({
  /** "1 of 4 merged": merged ones of those merged or still open; closed ones are not counted. */
  summary: z.string(),
  merged: z.number().int(),
  total: z.number().int(),
  list: z.array(cardPrRow),
  /** PR/MRs past `list`. */
  more: z.number().int().optional(),
  /** What could not be read, so the list may lack some; absent when everything answered. */
  unread: z.string().optional(),
});
export type CardPrsView = z.output<typeof cardPrs>;
