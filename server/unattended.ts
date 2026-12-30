import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { tasksApproveRpc, tasksUnattendedRpc } from "../shared/ui.ts";
import { instructionsParts, instructionTexts, templateRelied } from "./api/reads.ts";
import { resolveEntity } from "./api/resolve.ts";
import { agentHold } from "./api/start-verdict.ts";
import { ownerError, type WriteContext } from "./api/writes.ts";
import { otherRules } from "./other-rules.ts";
import { approvalHash, hashText } from "./runner/seen.ts";

/**
 * The task screen's "Unattended starts": which instructions the person approved for a start nobody
 * presses, the approval itself, and the other rules of this Mac that could select the card. Registered
 * for Paseo's own screen only, never described to God Mode: nothing ChatGPT says approves a text.
 */

type Read = RpcOutput<typeof tasksUnattendedRpc>;

export async function readUnattended(ctx: WriteContext, input: RpcInput<typeof tasksUnattendedRpc>): Promise<Read> {
  const fail = (error: string): Read => ({ parts: [], rules: [], error });
  const owner = ownerError(ctx);
  if (owner) return fail(owner);
  const seen = ctx.dashboard.seen;
  if (!seen) return fail("Paseo Dash has not started");
  const found = resolveEntity([...ctx.dashboard.spaces.values()], "task", input.task);
  if (!found.ok) return fail(found.error);
  const { entity: task, space, loaded } = found.value;
  const parts = await instructionsParts(space, loaded, ctx.dashboard);
  const confirmed = ctx.dashboard.autopilot?.confirmed(space.record.key, task) ?? [];
  const facts = seen.approvalFacts(space.record.key, parts).map((fact, index) =>
    fact.state !== "approved" && confirmed.includes(hashText(parts[index]!.text)) ? { ...fact, state: "confirmed" as const, diff: [] } : fact,
  );
  // A card held from every automatic start is taken by no rule; the screen says what holds it.
  return { parts: facts, rules: agentHold(ctx.dashboard, space.sync.plan, task) ? [] : otherRules(ctx.dashboard, space, task), error: "" };
}

/** Approves exactly the texts the screen showed: any of them changed since, and nothing is approved. */
export function approveInstructions(ctx: WriteContext, input: RpcInput<typeof tasksApproveRpc>): RpcOutput<typeof tasksApproveRpc> {
  const owner = ownerError(ctx);
  if (owner) return { ok: false, error: owner };
  const seen = ctx.dashboard.seen;
  if (!seen) return { ok: false, error: "Paseo Dash has not started" };
  const found = resolveEntity([...ctx.dashboard.spaces.values()], "task", input.task);
  if (!found.ok) return { ok: false, error: found.error };
  const { space, loaded } = found.value;
  const parts = instructionTexts(space.sync.root, loaded, templateRelied(ctx.dashboard, space.record.key, loaded.entity));
  const shown = input.hashes.map((hash) => parts.find((part) => approvalHash(part) === hash));
  if (shown.some((part) => !part)) return { ok: false, error: "The instructions or the project changed since they were shown; nothing was approved. Review them again." };
  for (const part of shown) seen.approve(space.record.key, part!);
  void ctx.dashboard.autopilot?.pass(ctx, true).catch(() => undefined);
  return { ok: true, error: "" };
}
