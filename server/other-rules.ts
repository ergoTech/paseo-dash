import type { Task } from "../shared/model.ts";
import type { SpaceEntry } from "./api/resolve.ts";
import type { Dashboard } from "./dashboard.ts";
import { inScope } from "./managed/plan.ts";

/**
 * The rules of this Mac that could select a card although nobody asked for a start of that card: the
 * autopilot of its line and the managed queue of its project. Each as one clause without a period.
 * Flags and queues are per machine: another machine's rules are not known here.
 */
export function otherRules(dashboard: Dashboard, space: SpaceEntry, task: Task): string[] {
  const project = task.project;
  if (!project) return [];
  const key = space.record.key;
  const rules: string[] = [];
  const line = dashboard.autopilot?.lineFlag(key, project);
  if (line) {
    rules.push(
      line.paused
        ? `the line autopilot of ${project} is on but paused: resumed, it starts the line's ready tasks one at a time, this one among them`
        : `the line autopilot of ${project} is on: it starts the line's ready tasks one at a time, this one among them, whatever its labels`,
    );
  }
  const policy = dashboard.queue?.store.policy(key, project);
  if (policy?.enabled) {
    const scope = policy.labels.length ? `cards with any of the labels ${policy.labels.join(", ")}` : "every card of the project";
    if (inScope(task, { project, labels: policy.labels })) {
      const stopped = dashboard.queue!.store.objection(key, project);
      rules.push(`the managed queue of ${project} is on for ${scope}, so it can select this card${stopped ? ` once it runs again (now: ${stopped})` : ""}`);
    } else rules.push(`the managed queue of ${project} is on for ${scope}: this card has none of them, so the queue leaves it`);
  }
  return rules;
}
