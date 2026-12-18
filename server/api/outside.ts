import type { Task } from "../../shared/model.ts";
import { type OutsideChat, outsideChatText } from "../../shared/chats.ts";
import type { Dashboard } from "../dashboard.ts";
import { cut } from "./view.ts";

/**
 * A card a chat outside the dashboard already works on (JOBBY-8DE2P, 03-model.md, Start checks): the
 * sentence a start, start_check and start_candidates say, and what to do. Empty when no such chat is
 * open. The plan records nothing of such work, so this is read from Paseo at every start.
 */

export const OUTSIDE_NEXT = "continue in that chat, or archive it (or rename it, if it only mentions this task) and start again";

/** Why the card is not a candidate: the first chat, and how many more there are. */
export function outsideReason(chats: OutsideChat[]): string {
  const more = chats.length > 1 ? `; ${chats.length - 1} more chat${chats.length === 2 ? "" : "s"} name it` : "";
  return cut(`${outsideChatText(chats[0]!)} [chat ${chats[0]!.chat_id}] works on it outside the dashboard, and a start would repeat that work${more}`, 300);
}

/**
 * What stops a start of the task: an open chat outside the dashboard names it, or Paseo's agents could
 * not be listed, so none can be ruled out. "" when nothing is in the way.
 */
export async function outsideRefusal(dashboard: Dashboard, task: Pick<Task, "id" | "title">): Promise<string> {
  const read = await dashboard.outsideChats.read();
  const name = `«${task.title}» (${task.id})`;
  if (!read.ok) return `Cannot tell whether a chat outside the dashboard already works on ${name}: Paseo's agents could not be listed (${read.error}); try the start again.`;
  const chats = dashboard.outsideChats.of(task.id);
  return chats.length ? `${name}: ${outsideReason(chats)}. ${OUTSIDE_NEXT[0]!.toUpperCase()}${OUTSIDE_NEXT.slice(1)}.` : "";
}
