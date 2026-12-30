import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * What a hold whose agent is gone waits on, strongest first (server/gone.ts; 03-model.md, A hold whose
 * agent is gone): the agent's `blocked:` report or its handoff's open questions, work not merged yet,
 * the tasks it depends on, QA (or a deploy before it), the first acceptance line still open, and last
 * the release.
 */
export const GONE_EVIDENCE = ["blocked", "question", "work", "dependencies", "deploy", "qa", "acceptance", "release"] as const;
export type GoneEvidence = (typeof GONE_EVIDENCE)[number];

/**
 * This Mac's switch for reading such holds by their evidence (server/gone.ts). `on`, the default: they
 * leave Working for Needs you («Agent gone»), with the step from the evidence, and the ones that ask
 * nothing go to Abandoned. `shadow`: the reads say what they said before, and the sync pass logs how
 * many holds would read differently. Settings screen only: never described to God Mode.
 */
export const GONE_MODES = ["shadow", "on"] as const;
export type GoneMode = (typeof GONE_MODES)[number];

const settings = z.object({ mode: z.enum(GONE_MODES) });

export const goneSettingsRpc = defineRpc({
  name: "runs.agent_gone",
  input: z.object({}),
  output: settings.extend({ error: z.string() }),
});

export const goneSettingsSetRpc = defineRpc({
  name: "runs.agent_gone.set",
  input: settings,
  output: settings.extend({ ok: z.boolean(), error: z.string() }),
});
