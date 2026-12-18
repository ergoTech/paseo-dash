import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { danglingRun, type Task } from "../shared/model.ts";
import { opaqueId } from "./plan/ids.ts";
import type { Dashboard } from "./dashboard.ts";
import { readJsonFile, writeJsonFile } from "./json-file.ts";
import type { Operation } from "./sync/ops.ts";

/**
 * A done or canceled task whose run was never ended (a hub edited the plan file by hand) holds
 * nothing, and its own changes stay refused until the run is released (server/sync/ops.ts). On the
 * Mac that has a record of that run (runs.json) this module ends it: the same `release` as the
 * button, with the status the task already has, so only `run_ended` is written. Only under this
 * Mac's switch (`dangling-release.json`), off unless turned on; read on every use, like godmode.json
 * and plan-tools.json. A Mac without a record of the run does nothing: its card carries a plan
 * problem (server/plan/load.ts) until someone releases it.
 */

const fileSchema = z.object({ version: z.literal(1), enabled: z.boolean() });

export const DANGLING_RELEASE_FILE = "dangling-release.json";

/** Off unless a valid file turns it on. */
export function danglingReleaseOn(dataDir: string): boolean {
  try {
    const parsed = fileSchema.safeParse(JSON.parse(readFileSync(join(dataDir, DANGLING_RELEASE_FILE), "utf8")));
    return parsed.success && parsed.data.enabled;
  } catch {
    return false;
  }
}

/** The owner's check at start: a file that cannot be used is moved aside (and reads as off meanwhile). */
export function checkDanglingReleaseFile(dataDir: string): string | undefined {
  return readJsonFile(join(dataDir, DANGLING_RELEASE_FILE), fileSchema, () => ({ version: 1 as const, enabled: false })).movedAside;
}

interface Owner {
  dataDir: string;
  owner: boolean;
  ownerReason: string;
}

export function readDanglingReleaseSettings(dashboard: Owner): { enabled: boolean; error: string } {
  return { enabled: danglingReleaseOn(dashboard.dataDir), error: dashboard.owner ? "" : dashboard.ownerReason };
}

export function writeDanglingReleaseSettings(dashboard: Owner, change: { enabled: boolean }): { enabled: boolean; ok: boolean; error: string } {
  const fail = (error: string) => ({ enabled: danglingReleaseOn(dashboard.dataDir), ok: false, error });
  if (!dashboard.owner) return fail(dashboard.ownerReason || "Paseo Dash has not started");
  try {
    writeJsonFile(join(dashboard.dataDir, DANGLING_RELEASE_FILE), { version: 1, enabled: change.enabled });
  } catch (error) {
    return fail(`not saved: ${String((error as Error)?.message ?? error)}`);
  }
  return { enabled: danglingReleaseOn(dashboard.dataDir), ok: true, error: "" };
}

/** What a pass did, for the log and the tests: the tasks whose run it ended. */
export interface DanglingPass {
  released: string[];
}

/**
 * One pass over every connected space: ends the open runs of done and canceled tasks that this Mac
 * has a record of. The status and the run are read again right before each write, and the operation
 * carries both: a card reopened, or claimed by another run, meanwhile is refused, not overwritten.
 */
export async function releaseDangling(dashboard: Dashboard, now: () => Date = () => new Date(), log: (line: string) => void = (line) => console.error(`dashboard: ${line}`)): Promise<DanglingPass> {
  const pass: DanglingPass = { released: [] };
  if (!dashboard.owner || !dashboard.runs || !danglingReleaseOn(dashboard.dataDir)) return pass;
  for (const entry of dashboard.spaces.values()) {
    const key = entry.record.key;
    const open: Task[] = [];
    for (const loaded of entry.sync.plan.entities.values()) {
      const task = loaded.entity;
      if (task.type === "task" && danglingRun(task)) open.push(task);
    }
    for (const seen of open) {
      const run = seen.run_id ? dashboard.runs.runs.get(seen.run_id) : undefined;
      // Only the Mac that has this run's record ends it: another one cannot tell the run is not at work.
      if (!run || run.space !== key || run.task !== seen.id) continue;
      // Read again: the plan may have moved since the list was made.
      const current = entry.sync.plan.entities.get(seen.id)?.entity;
      if (current?.type !== "task" || !danglingRun(current) || current.run_id !== run.run_id) continue;
      const status = current.status as "done" | "canceled";
      const at = now().toISOString();
      const op: Operation = { op_id: opaqueId("op"), kind: "release", id: current.id, run_id: run.run_id, to: status, expect_status: status, at };
      const { outcomes } = entry.sync.record([op]);
      const outcome = (await outcomes).get(op.op_id);
      if (outcome?.status !== "applied") {
        const why = !outcome ? "no answer" : "reason" in outcome ? outcome.reason : "already ended";
        log(`run ${run.run_id} of ${current.id} (${status}) was not ended: ${why}`);
        continue;
      }
      log(`ended run ${run.run_id} of ${current.id}: it was ${status} with the run left open; only run_ended was written`);
      pass.released.push(current.id);
      // The run is over: an agent still at work in it stops, as after a release by hand (D23). Not waited for.
      void dashboard.stopAgentOf(run).catch((error: unknown) => log(`its agent could not be stopped: ${String((error as Error)?.message ?? error)}`));
      dashboard.events?.record({
        kind: "released",
        task: current.id,
        space: key,
        project: run.project,
        run_id: run.run_id,
        chat_id: run.agentId ?? "",
        workspace_id: run.workspaceId ?? "",
        at,
        summary: `its run was left open on a ${status} task and was ended; the status stays ${status}`,
        title: current.title,
      });
    }
  }
  return pass;
}
