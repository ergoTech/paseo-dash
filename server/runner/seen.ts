import { createHash } from "node:crypto";
import { z } from "zod";
import type { TaskIntent } from "../../shared/model.ts";
import { readJsonFile, writeJsonFile } from "../json-file.ts";

/**
 * What the local user saw of the instructions, and what they approved (05-architecture.md, Security):
 * per task, its brief, acceptance list and latest handoff; per space, its start template.
 *
 * Seen: Paseo's own task screen showed them, or the start confirmation did. A start says whether they
 * changed since, and the Paseo UI shows the diff. Reads through God Mode and writes through ChatGPT, an
 * import or a run's agent do not count, since they carry other people's words.
 *
 * Approved: the user's explicit yes to unattended execution of exactly this text in this project:
 * "Approve for unattended starts" on the task screen, or a brief they typed themselves in a new task
 * that asks for its start. Showing a text approves nothing. An approval covers exactly that text, title
 * and project: under another of any of them it covers nothing.
 */

export interface Scope {
  project: string;
  title: string;
}

/** A scope as one comparable string; "" for a part that has none (the space's template). */
export function scopeKey(scope: Scope | undefined): string {
  return scope ? JSON.stringify([scope.project, scope.title]) : "";
}

/** One part of the instructions: a task's brief, acceptance and handoff, or a space's start template. */
export interface InstructionsPart {
  /** `task:<id>` or `template`. */
  key: string;
  /** What a person calls it: "the brief and acceptance", "the space's start template". */
  name: string;
  text: string;
  /** The git author of its file's last change, a hint only. */
  author: string;
  /** What else an approval is bound to: the task's title, sent in the prompt, and its project, whose repository the agent works in. */
  scope?: Scope;
  /** It stands for the built-in template (REMOVED_TEMPLATE_TEXT): never sent as a template. */
  builtin?: true;
}

/** A part as an approval looks at it; `hash` names this text in this scope, as `approve` expects it. */
export interface ApprovalFact {
  key: string;
  name: string;
  hash: string;
  /** none: never approved; changed: approved as another text, under another title or in another project. */
  state: "approved" | "changed" | "none";
  author: string;
  scope?: Scope;
  /**
   * Changed text: what changed since the approval; otherwise the whole text; empty once approved.
   * Never cut: the person approves all of it.
   */
  diff: DiffLine[];
}

export interface DiffLine {
  op: "+" | "-" | " " | "…";
  text: string;
}

export interface PartFact {
  key: string;
  name: string;
  hash: string;
  state: "unchanged" | "changed" | "unseen";
  author: string;
  /** For a changed part the changed lines with context; for an unseen part all of it; else empty. */
  diff: DiffLine[];
}

/** `text` is null when the seen text was too long to keep; then a change shows no diff. */
const entry = z.object({ hash: z.string(), text: z.string().nullable() });
type Entry = z.output<typeof entry>;
// Version 1 kept one hash for the brief, acceptance and template together, which cannot show what
// changed; its records are dropped, so everything reads as not seen once.
// `approved` is absent in files written before approvals existed. Their records only say what was
// shown, so none of them becomes an approval.
const fileSchema = z.union([
  z.object({ version: z.literal(2), seen: z.record(z.string(), entry).default({}), approved: z.record(z.string(), entry).default({}) }),
  z.object({ version: z.literal(1) }).transform(() => ({ version: 2 as const, seen: {} as Record<string, Entry>, approved: {} as Record<string, Entry> })),
]);

/** A seen text longer than this is kept as its hash only, and a change of it shows no diff. */
const MAX_KEPT = 64_000;
/** Lines of context around a change. */
const CONTEXT = 2;
/** Longest diff an answer carries; the rest is cut with a note. */
const MAX_DIFF_LINES = 400;
/** Above this many line pairs the common lines are not searched for; the change shows whole. */
const MAX_PAIRS = 4_000_000;

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 24);
}

/** The hash of a text in its scope: what an approval covers. */
export function approvalHash(part: Pick<InstructionsPart, "text" | "scope">): string {
  return hashText(JSON.stringify([scopeKey(part.scope), part.text]));
}

export const TEMPLATE_PART = "template";

export function taskPartKey(taskId: string): string {
  return `task:${taskId}`;
}

const ANALYSIS_LINE = "Intent: analysis only";

/**
 * The template part of a space whose own start template was approved here and is gone: a start now
 * sends the built-in one, which that approval did not cover.
 */
export const REMOVED_TEMPLATE_TEXT = "The space's own start template was removed: a start sends the built-in one.";

/**
 * A task's brief, acceptance lines and latest handoff as one text, the way the task screen shows
 * them. Without a handoff the text is what it was before handoffs existed, so seen records stay valid.
 */
export function taskInstructions(brief: string, acceptance: string[], handoff = "", clarifications = "", intent: TaskIntent = "implement"): string {
  const lines = acceptance.map((a) => `- [ ] ${a.trim()}`);
  return [
    // Only when it is not the default: a card without one keeps the text, and the approvals, it had.
    intent === "analysis" ? ANALYSIS_LINE : "",
    brief.trim(),
    lines.length ? `Acceptance:\n${lines.join("\n")}` : "",
    clarifications.trim() ? `Clarifications:\n${clarifications.trim()}` : "",
    handoff.trim() ? `Handoff:\n${handoff.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** What the task part of the instructions is called, as a start confirmation names it. */
export function taskPartName(handoff: string | undefined, clarifications?: string, intent: TaskIntent = "implement"): string {
  const names = [...(intent === "analysis" ? ["the analysis-only intent"] : []), "the brief", "acceptance", ...(clarifications ? ["clarifications"] : []), ...(handoff ? ["handoff"] : [])];
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

export class SeenStore {
  private readonly path: string;
  private readonly seen: Record<string, Entry>;
  private readonly approvals: Record<string, Entry>;
  readonly movedAside: string | undefined;

  constructor(path: string) {
    this.path = path;
    const read = readJsonFile(path, fileSchema, () => ({ version: 2 as const, seen: {}, approved: {} }));
    this.seen = read.value.seen;
    this.approvals = read.value.approved;
    this.movedAside = read.movedAside;
  }

  /** The user was shown this text. It approves nothing. */
  mark(space: string, part: Pick<InstructionsPart, "key" | "text">): void {
    this.seen[`${space}/${part.key}`] = { hash: hashText(part.text), text: kept(part.text) };
    this.save();
  }

  /** The user's explicit yes to unattended execution of this part; it was seen too. */
  approve(space: string, part: Pick<InstructionsPart, "key" | "text" | "scope">): void {
    this.approvals[`${space}/${part.key}`] = { hash: approvalHash(part), text: kept(part.text) };
    this.mark(space, part);
  }

  /** A space's start template was approved here at some time. */
  approvedTemplate(space: string): boolean {
    return this.approvals[`${space}/${TEMPLATE_PART}`] !== undefined;
  }

  approved(space: string, part: Pick<InstructionsPart, "key" | "text" | "scope">): boolean {
    return this.approvals[`${space}/${part.key}`]?.hash === approvalHash(part);
  }

  approvalFacts(space: string, parts: InstructionsPart[]): ApprovalFact[] {
    return parts.map((part): ApprovalFact => {
      const hash = approvalHash(part);
      const last = this.approvals[`${space}/${part.key}`];
      const base = { key: part.key, name: part.name, hash, author: part.author, ...(part.scope ? { scope: part.scope } : {}) };
      if (last?.hash === hash) return { ...base, state: "approved", diff: [] };
      const whole = () => part.text.split("\n").map((text): DiffLine => ({ op: "+", text }));
      if (!last) return { ...base, state: "none", diff: whole() };
      // Only the changed lines when the title and project are the approved ones; else all of it again.
      const sameScope = last.text !== null && last.text !== part.text && approvalHash({ text: last.text, scope: part.scope }) === last.hash;
      return { ...base, state: "changed", diff: sameScope ? lineDiff(last.text!, part.text, Infinity) : whole() };
    });
  }

  private save(): void {
    writeJsonFile(this.path, { version: 2, seen: this.seen, approved: this.approvals });
  }

  /** Whether each part changed since the local user last saw it, with what changed. */
  facts(space: string, parts: InstructionsPart[]): PartFact[] {
    return parts.map((part): PartFact => {
      const hash = hashText(part.text);
      const last = this.seen[`${space}/${part.key}`];
      const base = { key: part.key, name: part.name, hash, author: part.author };
      if (!last) return { ...base, state: "unseen", diff: cap(part.text.split("\n").map((text) => ({ op: "+", text }))) };
      if (last.hash === hash) return { ...base, state: "unchanged", diff: [] };
      const diff: DiffLine[] = last.text !== null ? lineDiff(last.text, part.text) : [{ op: "…", text: "too long to compare; read it in full" }];
      return { ...base, state: "changed", diff };
    });
  }
}

/** What an unattended start of `task` waits for. */
export function needsApproval(task: string, parts: { name: string }[]): string {
  return `${task}: approve ${parts.map((part) => part.name).join(", ")} for unattended starts on its screen; showing a text does not approve it`;
}

/**
 * One sentence for all parts, as God Mode's start confirmation reads it: "unchanged since you last
 * saw them", "changed since you last saw them (per git: anna)", "not seen by you yet (per git: anna)";
 * when the parts differ, each is named.
 */
export function factText(facts: PartFact[]): string {
  const phrase = (fact: PartFact) => {
    const by = fact.author ? ` (per git: ${fact.author})` : "";
    if (fact.state === "unchanged") return "unchanged since you last saw them";
    return fact.state === "changed" ? `changed since you last saw them${by}` : `not seen by you yet${by}`;
  };
  const phrases = facts.map(phrase);
  if (new Set(phrases).size <= 1) return phrases[0] ?? "unchanged since you last saw them";
  return facts.map((fact, index) => `${fact.name}: ${phrases[index]}`).join("; ");
}

function kept(text: string): string | null {
  return text.length <= MAX_KEPT ? text : null;
}

function cap(lines: DiffLine[], max = MAX_DIFF_LINES): DiffLine[] {
  if (lines.length <= max) return lines;
  return [...lines.slice(0, max), { op: "…", text: `${lines.length - max} more lines` }];
}

/** A line diff of two texts: the changed lines with a little context, each gap marked "…". */
export function lineDiff(before: string, after: string, max = MAX_DIFF_LINES): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  let full: DiffLine[];
  if (a.length * b.length > MAX_PAIRS) {
    full = [...a.map((text): DiffLine => ({ op: "-", text })), ...b.map((text): DiffLine => ({ op: "+", text }))];
  } else {
    // lcs[i][j]: the length of the longest common subsequence of a[i..] and b[j..].
    const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--) {
        lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
      }
    }
    full = [];
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) {
        full.push({ op: " ", text: a[i]! });
        i++;
        j++;
      } else if (j < b.length && (i === a.length || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) {
        full.push({ op: "+", text: b[j]! });
        j++;
      } else {
        full.push({ op: "-", text: a[i]! });
        i++;
      }
    }
  }
  const changed = full.map((line) => line.op !== " ");
  const out: DiffLine[] = [];
  full.forEach((line, index) => {
    let near = false;
    for (let k = Math.max(0, index - CONTEXT); k <= Math.min(full.length - 1, index + CONTEXT) && !near; k++) near = changed[k]!;
    if (near) out.push(line);
    else if (out.at(-1)?.op !== "…") out.push({ op: "…", text: "" });
  });
  return cap(out, max);
}
