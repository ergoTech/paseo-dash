import type { AgentSettings } from "./profiles.ts";

/**
 * The consult pilot (JOBBY-5BKEA): an opt-in for one task's start through God Mode (`consult` of
 * start_check and start_task) that pins what the agent runs on and asks it to consult the user for
 * advice at a concrete blocker. Nothing here starts, calls or pays for another model.
 *
 * What was checked before this was written (2026-12-18; sources: claude.com/blog/the-advisor-strategy,
 * platform.claude.com/docs/en/agents-and-tools/tool-use/advisor-tool, code.claude.com/docs/en/advisor, the
 * @getpaseo/protocol 0.13 `AgentSessionConfig` types, and, for the God Mode block, the user's own
 * `list_slash_commands` on this Mac: `/advisor` `available=false`). None of it is guaranteed by a test:
 * - The Messages API advisor tool (`advisor_20260301`, beta header `advisor-tool-2026-03-01`) needs an
 *   API client and API billing; Paseo Dash has no client and no key, and builds none.
 * - Claude Code has its own advisor (`/advisor`, the `advisorModel` setting, the `--advisor` flag): on a
 *   subscription it counts toward the plan's limits and Sonnet 5.5 may be paired with Opus 5 or later.
 *   But `/advisor` writes `~/.claude/settings.json`, Paseo's agent creation (`provider`, `model`,
 *   `thinkingOptionId`, `modeId`, `featureValues`) has no advisor field, and on this Mac Paseo lists
 *   `/advisor` as not available to God Mode (it changes settings outside Paseo's control). Setting it
 *   through a first message or by editing global settings would be a workaround of that block.
 *   So `native` is unavailable, and it is said so, never started.
 * - `/paseo-advisor` is a custom skill that starts a second agent: not native, and not used here.
 * - What stays is `manual`: the instruction below, the agent ends its turn and the user answers in the
 *   same chat. Paseo Dash sends nothing to that agent afterwards (only the user's own feedback does).
 */

export const CONSULT_MODES = ["manual", "native"] as const;
export type ConsultMode = (typeof CONSULT_MODES)[number];

/**
 * What a pilot may run on: the policy's Sonnet, the executor of local tasks, at medium (the policy's
 * effort) or high (a person's pick). Written out, not read from model-policy.ts, which this module's
 * importers load first; a test holds the model equal and the policy's efforts allowed.
 */
export const PILOT_PROVIDER = "claude";
export const PILOT_MODEL = "claude-sonnet-5-6";
export const PILOT_EFFORTS: readonly string[] = ["medium", "high"];

/** Why `native` never starts, in the words a person and ChatGPT read. */
export const NATIVE_SHORT = "native advisor: unavailable";
export const NATIVE_UNAVAILABLE = `${NATIVE_SHORT}. Claude Code's /advisor changes ~/.claude/settings.json and Paseo blocks it for God Mode; Paseo agents are created without an advisor setting; the Messages API advisor tool needs an API client and API billing, which Paseo Dash does not have. Nothing is started. Ask for consult manual, or none`;

/**
 * What the pilot pinned: the same three values the agent is created with. A named profile's
 * `featureValues` are not pinned; they never change the model.
 */
export interface Pilot {
  consult: "manual";
  provider: string;
  model: string;
  effort: string;
}

export type PilotCheck = { ok: true; pilot: Pilot } | { ok: false; error: string };

/**
 * Whether the settings a start resolved are exactly the pilot's: Claude, Sonnet 5.6, medium or high,
 * each one listed by Paseo now. A value that is another, or that Paseo's lists could not confirm, stops
 * the pilot before anything is created: a pilot never runs on a fallback.
 */
export function checkPilot(settings: AgentSettings): PilotCheck {
  const [provider = "", ...rest] = settings.provider.split("/");
  const model = rest.join("/") || settings.modelId;
  const effort = settings.thinkingOptionId ?? "";
  const stop = (why: string): PilotCheck => ({ ok: false, error: `Consult pilot not started: ${why}. Nothing was started; no other model was used instead.` });
  if (provider !== PILOT_PROVIDER) return stop(`the agent would run on provider «${provider || "unknown"}», not ${PILOT_PROVIDER}`);
  if (model !== PILOT_MODEL) return stop(`the agent would run on ${model || "an unknown model"}, not ${PILOT_MODEL} (${settings.model})`);
  if (!settings.models.some((m) => m.id === PILOT_MODEL)) return stop(`Paseo's model list could not confirm ${PILOT_MODEL} on this Mac`);
  if (!effort) return stop(`the effort is not known (${settings.effort})`);
  if (!PILOT_EFFORTS.includes(effort)) return stop(`the effort would be «${effort}», not ${PILOT_EFFORTS.join(" or ")}`);
  if (!settings.efforts.some((e) => e.id === effort)) return stop(`Paseo's effort list for ${PILOT_MODEL} could not confirm «${effort}»`);
  return { ok: true, pilot: { consult: "manual", provider: PILOT_PROVIDER, model, effort } };
}

/** The pinned values as one sentence, shared by the read-back and the start's report. */
export function pilotPinned(pilot: Pilot): string {
  return `pinned ${pilot.provider}/${pilot.model}, effort ${pilot.effort}, no fallback model`;
}

/** What is known and not known about consults and costs of a run; unknown stays unknown, never 0. */
export const PILOT_COSTS = "Cost: not reported by Paseo for a run; whether and how often the agent asks, and what a consult costs, is unknown here (not zero). Paseo Dash starts no other model.";

/** How the user goes on when the agent asks for advice. */
export const PILOT_CONTINUE = "When the agent stops with a request for advice, answer it in the same chat (the task's chat_id); it goes on from your answer. Nothing resumes it on its own.";

/** What God Mode keeps of a field it shows in a read-back. */
export const READ_BACK_CHARS = 200;

/**
 * The read-back's sentences, longest first. God Mode keeps the first 200 characters of a field it
 * shows, and a person's-work mark may stand before this one in the same field, so the caller takes
 * the longest that fits the room left. Each says that it is manual, what is pinned and that native is
 * unavailable; only the longest says that the agent waits and that cost is unknown.
 */
export function pilotReadBacks(pilot: Pilot): string[] {
  return [
    `Consult manual, no ${NATIVE_SHORT}: ${pilotPinned(pilot)}; the agent asks you at a blocker and waits in its chat. Cost unknown.`,
    `Consult manual, no native advisor: ${pilot.provider}/${pilot.model} ${pilot.effort} pinned, no fallback; the agent waits for you in its chat.`,
    `Consult manual: ${pilot.model} ${pilot.effort} pinned, no native advisor.`,
  ];
}

/** The longest read-back that fits `room` characters; the shortest when none does. */
export function pilotReadBack(pilot: Pilot, room: number = READ_BACK_CHARS): string {
  const all = pilotReadBacks(pilot);
  return all.find((text) => text.length <= room) ?? all.at(-1)!;
}

/** The start check's `consult`: the read-back's facts in full. */
export function pilotFacts(pilot: Pilot): string {
  return `Consult manual: ${pilotPinned(pilot)}. The agent asks you for advice at a concrete blocker, then stops and waits for your answer in its chat. ${NATIVE_UNAVAILABLE}. ${PILOT_CONTINUE} ${PILOT_COSTS}`;
}

/** The report of a start that went on. */
export function pilotReport(pilot: Pilot, modelText: string, effortText: string): string {
  return `Consult manual: started ${pilotPinned(pilot)} (${modelText}; effort ${effortText}). ${PILOT_CONTINUE} ${PILOT_COSTS}`;
}

/** The heading of the section; tests and readers find it by this. */
export const MANUAL_CONSULT_SECTION_MARK = "## Consult (manual)";

/** The instruction the agent gets when the pilot is on: what a blocker is, what to write, and to stop. */
export function manualConsultSection(tools: boolean): string {
  const report = tools
    ? '2. Report it as blocked with task_report (state "blocked", a short "blocker", waiting_for "user") and put the request in your reply.'
    : "2. Put the request in your reply and say that you are blocked and wait for the user.";
  return `${MANUAL_CONSULT_SECTION_MARK}

For this task the user turned on manual consulting. Nobody is consulted automatically: no other model or agent is started for you, and you must not start one or change your own model, effort or settings.

When you meet a concrete blocker you cannot reasonably settle yourself (a decision between real options, or a failure that your attempts did not explain), do not guess and do not go on:

1. Write one short request for advice with exactly these parts: Problem, Evidence (what you saw: files, output, errors), Attempts (what you tried and what came of it), Options (the ones you see, with their trade-offs), Question (one question the answer must settle).
${report}
3. End your turn and wait. Do not continue the work, do not pick an option yourself, and do not resume on your own.
4. Go on only when the user answers in this same chat. Treat the answer as advice: if your own evidence contradicts it, say so and ask again instead of following it blindly.

Ask only at a real blocker, not for routine choices.`;
}
