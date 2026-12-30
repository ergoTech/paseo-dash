import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { RpcOutput } from "@getpaseo/plugin";
import { taskIntent } from "../../shared/model.ts";
import type { uiStartCheckRpc } from "../../shared/ui.ts";
import { startWithoutAsking } from "../godmode-settings.ts";
import { realPathInside } from "../plan/load.ts";
import { spaceTemplate, templateWarnings } from "../runner/prompt.ts";
import { type ReadContext, startPrompt, type StartPlan } from "./reads.ts";
import { resolveEntity } from "./resolve.ts";

/**
 * The start confirmation's preview: what applies to this start, where each setting comes from, what
 * looks wrong and the first prompt. Everything is read as text; nothing from the plan repository is
 * run. No remote URL, provider feature value or token is put in it.
 */

type Preview = RpcOutput<typeof uiStartCheckRpc>["preview"];

/** What `defaults.human_labels` says that marks nothing, or not what was meant; the plan reads it leniently. */
export function humanLabelWarnings(root: string): string[] {
  const path = join(root, "space.yaml");
  if (!realPathInside(root, "space.yaml") || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) return [];
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(path, "utf8"));
  } catch {
    return ["space.yaml cannot be read as YAML: its rules may be out of date here."];
  }
  const defaults = (raw as { defaults?: unknown } | null)?.defaults;
  if (defaults === undefined || defaults === null) return [];
  if (typeof defaults !== "object" || Array.isArray(defaults)) return ["space.yaml defaults is not a map: no human-label rule applies."];
  const warnings: string[] = [];
  const typo = Object.keys(defaults).find((key) => key !== "human_labels" && /^human[-_ ]?labels?$/i.test(key));
  if (typo) warnings.push(`space.yaml defaults.${typo} is not read; the rule is defaults.human_labels.`);
  const value = (defaults as Record<string, unknown>).human_labels;
  if (value === undefined || value === null) return warnings;
  const items = Array.isArray(value) ? value : [value];
  if (items.some((item) => item !== null && !["string", "number", "boolean"].includes(typeof item))) {
    warnings.push("space.yaml defaults.human_labels is not a list of labels: the whole rule is ignored, so no task is marked as a person's work.");
  } else if (items.some((item) => typeof item === "string" && item.includes(","))) {
    warnings.push("space.yaml defaults.human_labels has a comma inside one label; write the labels as a list: [a, b].");
  }
  return warnings;
}

export function startPreview(ctx: ReadContext, task: string, plan: StartPlan | undefined): Preview {
  const found = resolveEntity([...ctx.dashboard.spaces.values()], "task", task);
  if (!found.ok) return { prompt: "", settings: [], warnings: [] };
  const { space, loaded, entity } = found.value;
  if (entity.type !== "task") return { prompt: "", settings: [], warnings: [] };
  const root = space.sync.root;
  const intent = plan?.intent ?? taskIntent(entity);
  const own = spaceTemplate(root) !== undefined;
  const warnings = [...(intent === "analysis" ? [] : templateWarnings(root)), ...humanLabelWarnings(root)];
  const raw = entity.intent?.trim().toLowerCase();
  if (raw && raw !== "implement" && raw !== "analysis") warnings.push(`The task's intent «${entity.intent}» is not known; it reads as analysis only.`);
  if (!plan) return { prompt: "", settings: [], warnings };

  const tools = Boolean(ctx.dashboard.bridge);
  if (!tools) warnings.push("The dashboard tools are not available: the agent cannot report on the task.");
  const spaceMode = space.sync.plan.space?.defaults.mode;
  if (spaceMode && plan.settings.modes.length && !plan.settings.modes.some((mode) => mode.id === spaceMode)) {
    warnings.push(`space.yaml defaults.mode «${spaceMode}» is not a mode of this provider.`);
  }

  const template =
    intent === "analysis"
      ? `built-in analysis template${own ? " (the space's own is written for implementation and is not used)" : ""}`
      : own
        ? "the space's templates/start-prompt.md, in the plan repository"
        : "built-in template of this plugin";
  const base = entity.base ? "the task" : space.sync.plan.space?.projects[entity.project ?? ""]?.trunk ? "the project's trunk in space.yaml" : "";
  const flagged = ctx.dashboard.autopilot?.confirmed(space.record.key, entity).length;
  const paused = ctx.dashboard.autopilot?.pausedFlag(space.record.key, entity.id);
  const line = ctx.dashboard.autopilot?.lineFlag(space.record.key, entity.project ?? "");
  const queue = [
    entity.manual_only ? "manual only (the task): nothing starts it on its own" : "",
    plan.facts.human ? "held from automatic starts (see above)" : "",
    paused !== undefined ? `this task's autopilot flag is paused: ${paused}` : flagged ? "queued for this Mac's autopilot" : "",
    line ? `this Mac's autopilot runs the ${entity.project} line${line.paused ? " (paused)" : ""}` : "",
    startWithoutAsking(ctx.dashboard.dataDir) ? "ChatGPT starts without asking" : "ChatGPT reads a start back first",
  ].filter(Boolean);
  return {
    prompt: startPrompt(ctx, plan, loaded, tools),
    settings: [
      { name: "Template", value: template },
      { name: "Task instructions", value: `${loaded.path}, in the plan repository` },
      { name: "Intent", value: `${intent} (${plan.intent !== taskIntent(entity) ? "picked here; a start keeps it on the task" : entity.intent ? "the task" : "the default"})` },
      { name: "Base", value: plan.base ? `${plan.base} (${base})` : "the project's default branch (Paseo)" },
      { name: "Agent", value: plan.settings.label },
      { name: "Model", value: plan.settings.model },
      { name: "Mode", value: plan.settings.mode },
      { name: "Effort", value: plan.settings.effort },
      { name: "Queue", value: queue.join("; ") },
    ],
    warnings,
  };
}
