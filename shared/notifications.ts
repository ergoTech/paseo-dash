import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * System notifications for decisions (05-architecture.md, Notifications): this machine's opt-in, off
 * unless turned on. Screens only, never described to God Mode. The task events and the Decisions view
 * do not depend on it.
 */

const state = z.object({
  enabled: z.boolean(),
  /** Whether this Paseo lets a plugin send notifications (0.18 and newer). */
  supported: z.boolean(),
  /** What the last send came to; empty before the first one since the plugin started. */
  last: z.string(),
  error: z.string(),
});
export type NotificationsState = z.output<typeof state>;

export const notificationsReadRpc = defineRpc({ name: "notifications.read", input: z.object({}), output: state });
export const notificationsSetRpc = defineRpc({ name: "notifications.set", input: z.object({ enabled: z.boolean() }), output: state });
