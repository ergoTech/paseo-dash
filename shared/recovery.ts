import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * The bounded recovery pilot (server/recovery/recovery.ts): this Mac's opt-in for a "continue" message
 * to an agent whose turn failed on a confirmed transient error. The screens use it; it is not
 * described to God Mode.
 */

/** `off`: nothing changes. `propose`: the retry is only shown. `continue`: the message is sent. */
export const RECOVERY_MODES = ["off", "propose", "continue"] as const;
export type RecoveryMode = (typeof RECOVERY_MODES)[number];

export const recoveryReadRpc = defineRpc({
  name: "recovery.read",
  input: z.object({}),
  output: z.object({ mode: z.enum(RECOVERY_MODES), error: z.string() }),
});

export const recoverySetRpc = defineRpc({
  name: "recovery.set",
  input: z.object({ mode: z.enum(RECOVERY_MODES) }),
  output: z.object({ ok: z.boolean(), error: z.string() }),
});

export const recoveryCancelRpc = defineRpc({
  name: "recovery.cancel",
  input: z.object({ task: z.string().trim().min(1).max(20) }),
  output: z.object({ ok: z.boolean(), error: z.string() }),
});
