import { taskIntent } from "../../shared/model.ts";
import { instructionTexts } from "../api/reads.ts";
import type { LoadedEntity } from "../plan/load.ts";
import { hashText, taskInstructions, TEMPLATE_PART } from "../runner/seen.ts";

/**
 * What a run's agent was started with, as one hash: the title and project, the brief, the acceptance
 * lines, the clarifications and the space's template. Without the handoff, which the agent writes
 * itself while it works.
 */
export function instructionsHash(root: string, loaded: LoadedEntity): string {
  const task = loaded.entity;
  const template = instructionTexts(root, loaded).find((part) => part.key === TEMPLATE_PART)?.text ?? "";
  const text = taskInstructions(loaded.brief, loaded.acceptance.map((a) => a.text), undefined, loaded.clarifications, loaded.entity.type === "task" ? taskIntent(loaded.entity) : "implement");
  return hashText(JSON.stringify([task.title, task.type === "task" ? (task.project ?? "") : "", text, template]));
}
