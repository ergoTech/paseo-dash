import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * This machine's switch for ending the runs a hand edit left open on done or canceled tasks
 * (server/dangling-release.ts): when on, Paseo Dash on the Mac that started such a run writes the
 * release itself, with the status the task already has. Off unless turned on. Settings screen only:
 * never described to God Mode, so ChatGPT cannot turn it on.
 */
const settings = z.object({ enabled: z.boolean() });

export const danglingReleaseSettingsRpc = defineRpc({
  name: "runs.dangling_release",
  input: z.object({}),
  output: settings.extend({ error: z.string() }),
});

export const danglingReleaseSettingsSetRpc = defineRpc({
  name: "runs.dangling_release.set",
  input: settings,
  output: settings.extend({ ok: z.boolean(), error: z.string() }),
});
