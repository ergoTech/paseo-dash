import type { RunRecord } from "./runs.ts";

/**
 * The model, mode and effort of a run's agent, as a person reads them on the task screen: what the start
 * passed to `agents.create`, then what Paseo reports of the agent now (a person may have changed it in
 * the chat, or the provider did not take it). A value nobody recorded or reported is said as unknown,
 * never assumed to match. "" for a run with neither: another machine's, or one older than the record.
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
  if (!asked && !reported) return "";
  const requested = asked ? `model ${asked.modelId || "unknown"}, mode ${asked.mode || "unknown"}, effort ${asked.effort || "unknown"}` : "unknown";
  const said = (what: string, want: string | undefined, got: string | undefined) =>
    `${what} ${got || "unknown"}${got && want && got !== want ? " (not the requested one)" : ""}`;
  const now = [said("model", asked?.modelId, reported?.modelId), said("mode", asked?.modeId, reported?.modeId), said("effort", asked?.effortId, reported?.effortId)];
  return `Requested: ${requested}. Paseo reports: ${now.join(", ")}`;
}
