interface Item {
  kind: string;
  task: string;
  title: string;
  why: string;
  cards?: readonly { task: string; title: string; note: string }[];
}

/**
 * Whether a Needs you item's one card says again what the item's row says: the same task, title and
 * reason. Such a card adds only its id, its links and where the reason comes from, so the row says the
 * reason in full. A merge list's card is never one: its place and its blockers are its own.
 */
export function repeatsRow({ kind, task, title, why, cards }: Item): boolean {
  const [card, second] = cards ?? [];
  return kind !== "merge" && card !== undefined && second === undefined && card.task === task && card.title === title && card.note === why;
}
