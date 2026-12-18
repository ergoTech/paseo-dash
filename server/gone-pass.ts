import { holdsTask } from "../shared/model.ts";
import type { Dashboard } from "./dashboard.ts";
import { localHost, localRun, tasksOf } from "./api/view.ts";
import { goneMode, goneStep } from "./gone.ts";
import { type Need, needOf, runActivity } from "./needs.ts";

/**
 * The runtime passes of the agent-gone reading (server/gone.ts). Neither writes to the plan, releases,
 * stops or starts anything; both only read and log.
 *
 *  - `shadowGone`, on every sync pass while this Mac's switch is `shadow`: reads every hold as the
 *    reads say it now and as they would with the switch on, and logs the holds that differ (their lane
 *    and evidence) when that list changes, so the switch can be turned on knowing what moves.
 *  - `goneStartPass`, once after the plugin starts: reads what became of this Mac's stopped runs' chats,
 *    then logs how this Mac's held runs stand (at work, waiting, gone, under an older host name) and,
 *    in shadow, what would move.
 */

/** Where a hold stands in overview: Working or not, and its item's list, actor and kind. */
export interface Lane {
  working: boolean;
  need: string;
  next: string;
}

/** The activities Working lists with the switch on (server/overview.ts). */
const AT_WORK: readonly string[] = ["launching", "working", "waiting"];

const laneOf = (need: Need | undefined, working: boolean): Lane => ({
  working,
  need: need ? `${need.by && need.by !== "owner" ? `queue ${need.by}` : "needs you"} ${need.kind}${need.gone ? ` (${need.gone.evidence})` : ""}` : "none",
  next: need?.next ?? "",
});

const laneText = (lane: Lane) => `${lane.working ? "Working + " : ""}${lane.need}`;

export interface ShadowRow {
  task: string;
  before: Lane;
  after: Lane;
}

/** Each hold of this Mac's spaces that reads differently with the switch on; pure but for the reads. */
export function shadowRows(dashboard: Dashboard, host = localHost(), now = Date.now()): { held: number; rows: ShadowRow[] } {
  const rows: ShadowRow[] = [];
  let held = 0;
  for (const { sync } of dashboard.spaces.values()) {
    for (const task of tasksOf(sync.plan).filter(holdsTask)) {
      held += 1;
      const open = task.status === "in_progress";
      const before = laneOf(needOf(dashboard, task, host, now, "shadow"), open);
      const after = laneOf(needOf(dashboard, task, host, now, "on"), open && AT_WORK.includes(runActivity(dashboard, task, host)));
      if (before.working !== after.working || before.need !== after.need || before.next !== after.next) rows.push({ task: task.id, before, after });
    }
  }
  return { held, rows };
}

/** One log line of the differences, cut so a large plan does not flood the log. */
export function shadowText(held: number, rows: ShadowRow[]): string {
  const moved = rows.filter((row) => laneText(row.before) !== laneText(row.after));
  const listed = moved.slice(0, 12).map((row) => `${row.task}: ${laneText(row.before)} → ${laneText(row.after)}`);
  const more = moved.length > listed.length ? `; and ${moved.length - listed.length} more` : "";
  const steps = rows.length - moved.length;
  return `agent-gone shadow: ${rows.length} of ${held} held runs read differently with the switch on (${moved.length} change list, ${steps} only their next step)${listed.length ? `: ${listed.join("; ")}${more}` : ""}`;
}

/** The last list each dashboard logged: a line is written only when it changes. */
const logged = new WeakMap<Dashboard, string>();

/** One shadow pass: logs the differences when they changed since the last pass; returns them. */
export function shadowGone(dashboard: Dashboard, log: (line: string) => void = (line) => console.error(`dashboard: ${line}`), host = localHost()): ShadowRow[] {
  if (!dashboard.owner || goneMode(dashboard.dataDir) !== "shadow") return [];
  const { held, rows } = shadowRows(dashboard, host);
  const key = rows.map((row) => `${row.task}|${laneText(row.before)}|${laneText(row.after)}|${row.before.next === row.after.next}`).join("\n");
  if ((logged.get(dashboard) ?? "") === key) return rows;
  logged.set(dashboard, key);
  log(shadowText(held, rows));
  return rows;
}

export interface StartPass {
  /** Held runs this Mac has a record of (or started and lost), by what their agent does. */
  held: number;
  atWork: number;
  gone: number;
  /** Of those, how many the plan records under another host name than this Mac's now. */
  renamed: number;
  hosts: string[];
}

/**
 * The pass after the plugin starts: what became of this Mac's stopped runs' chats is read once (Paseo's
 * listing, no agent loaded), then this Mac's holds are counted and logged. Runtime only.
 */
export async function goneStartPass(dashboard: Dashboard, log: (line: string) => void = (line) => console.error(`dashboard: ${line}`), host = localHost()): Promise<StartPass> {
  const pass: StartPass = { held: 0, atWork: 0, gone: 0, renamed: 0, hosts: [] };
  if (!dashboard.owner || !dashboard.runs) return pass;
  await dashboard.chats.read();
  const hosts = new Set<string>();
  for (const { sync } of dashboard.spaces.values()) {
    for (const task of tasksOf(sync.plan).filter(holdsTask)) {
      const run = localRun(dashboard.runs, task);
      if (!run && task.run_host !== host) continue;
      pass.held += 1;
      if (run && task.run_host && task.run_host !== host) {
        pass.renamed += 1;
        hosts.add(task.run_host);
      }
      if (goneStep(dashboard, task, host)) pass.gone += 1;
      else if (AT_WORK.includes(runActivity(dashboard, task, host))) pass.atWork += 1;
    }
  }
  pass.hosts = [...hosts].sort();
  if (!pass.held) return pass;
  const renamed = pass.renamed ? `; ${pass.renamed} recorded under an older name of this Mac (${pass.hosts.join(", ")}), read as this Mac's by their record` : "";
  log(`agent-gone: start pass (switch ${goneMode(dashboard.dataDir)}): this Mac holds ${pass.held} runs: ${pass.atWork} at work or waiting, ${pass.gone} whose agent is gone${renamed}`);
  shadowGone(dashboard, log, host);
  return pass;
}
