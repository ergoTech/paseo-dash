import type { RunRecord } from "./runs.ts";

/**
 * The mode and effort a run's agent runs with, as a person reads it on the task screen: what the start
 * passed to `agents.create`, then what Paseo reports of the agent where that differs (a person changed
 * it in the chat, or the provider did not take it). Nothing is filled in: a value no one reported is not said.
 */
export function runSettingsText(run: Pick<RunRecord, "asked" | "reported" | "pilot">): string {
  const base = settingsText(run);
  return run.pilot ? [base, pilotText(run.pilot, run.reported)].filter(Boolean).join(" · ") : base;
}

/**
 * What Paseo reports of a pilot's agent against what the pilot pinned. A value Paseo does not report is
 * said as not reported, never as matching; one that differs is said as it is, with no fix applied.
 */
function pilotText(pilot: NonNullable<RunRecord["pilot"]>, reported: RunRecord["reported"]): string {
  const pinned = `${pilot.provider}/${pilot.model}, effort ${pilot.effort}`;
  const checks: [string, string | undefined, string][] = [
    ["provider", reported?.providerId, pilot.provider],
    ["model", reported?.modelId, pilot.model],
    ["effort", reported?.effortId, pilot.effort],
  ];
  const differs = checks.filter(([, got, want]) => got && got !== want).map(([what, got, want]) => `${what} ${got}, not ${want}`);
  const unknown = checks.filter(([, got]) => !got).map(([what]) => what);
  const state = differs.length
    ? `Paseo reports ${differs.join("; ")}: it is not what the pilot pinned, check the chat${unknown.length ? `; ${unknown.join(", ")} not reported` : ""}`
    : unknown.length
      ? `Paseo has not reported ${unknown.join(", ")} yet${unknown.length < 3 ? "; the rest match" : ""}`
      : "Paseo reports exactly that";
  return `Consult pilot (manual): pinned ${pinned}. ${state}`;
}

function settingsText(run: Pick<RunRecord, "asked" | "reported">): string {
  const { asked, reported } = run;
  const differs = (want: string | undefined, got: string | undefined) => Boolean(got) && got !== want;
  const now = [
    reported?.modeId && differs(asked?.modeId, reported.modeId) ? `mode ${reported.modeId}` : "",
    reported?.effortId && differs(asked?.effortId, reported.effortId) ? `effort ${reported.effortId}` : "",
  ].filter(Boolean);
  if (!asked) return reported ? `Paseo reports ${[reported.modeId ? `mode ${reported.modeId}` : "", reported.effortId ? `effort ${reported.effortId}` : ""].filter(Boolean).join(", ")}` : "";
  const started = `Started${asked.modelId ? ` on ${asked.modelId}` : ""} in ${asked.mode} · effort ${asked.effort}`;
  return now.length ? `${started}. Paseo now reports the agent in ${now.join(", ")}` : started;
}
