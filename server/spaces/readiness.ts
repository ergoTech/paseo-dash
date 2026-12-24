import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { projectsReadinessRpc, ReadinessCheck } from "../../shared/projects.ts";
import type { SpaceEntry } from "../api/resolve.ts";
import { ownerError, type WriteContext } from "../api/writes.ts";
import { safe } from "../health.ts";
import type { PaseoApi } from "../paseo.ts";
import { type Shell, systemShell } from "./github.ts";
import { localProjects } from "./local.ts";
import { targetOf } from "./sharing.ts";

/**
 * A line's setup checklist (shared/projects.ts): plan access, mapping, agent provider and forge.
 * It reads what is already known (the last sync, Paseo's lists) and asks the forge with one GET
 * through this machine's gh or glab login. It never fetches, pushes, launches or writes, and every
 * text from git, Paseo or a CLI is redacted before it is returned.
 */

type Output = RpcOutput<typeof projectsReadinessRpc>;
type Item = Output["checks"][number];
type Verdict = Omit<Item, "check">;

const FORGE_MS = 8_000;
/** What a CLI says when the forge refused or it cannot ask at all; anything else (offline, rate limit, time out) judges nothing. */
const REFUSED = /not installed|\b(?:401|404)\b|Not Found|Bad credentials|auth login|not logged|Unauthorized/i;

const ok = (detail: string): Verdict => ({ state: "ok", detail });
const problem = (detail: string): Verdict => ({ state: "problem", detail });
const unknown = (detail: string): Verdict => ({ state: "unknown", detail });
const reason = (error: unknown): string => safe(String((error as Error)?.message ?? error));

function planAccess(space: SpaceEntry): Verdict {
  const { error, pending, lastFetchOk, lastPushOk } = space.sync.state;
  const waiting = pending ? ` ${pending} change(s) wait to be pushed.` : "";
  if (error) return problem(`The last sync of the plan repository failed: ${safe(error)}.${waiting}`);
  if (!lastFetchOk) return unknown(`The plan repository has not been read since the plugin started.${waiting}`);
  // A push rejected until its deadline leaves no error: unsent changes and no push are not a yes.
  if (pending && !lastPushOk) return unknown(`Last read ${lastFetchOk}; no push since the plugin started.${waiting}`);
  const pushed = lastPushOk ? `, last pushed ${lastPushOk}` : "; no push since the plugin started, so write access is not confirmed";
  return ok(`Last read ${lastFetchOk}${pushed}.${waiting}`);
}

async function mapping(ctx: WriteContext, paseo: PaseoApi, space: SpaceEntry, key: string): Promise<Verdict> {
  const mapped = space.record.mapping[key];
  const local = await localProjects(paseo, ctx.dashboard.git);
  const found = mapped ? local.find((p) => p.projectId === mapped) : undefined;
  return found ? ok(`${found.name} · ${found.rootPath ?? ""}`) : problem("No Paseo project on this Mac is mapped to this line: clone it or pick its checkout below.");
}

async function provider(ctx: WriteContext, paseo: PaseoApi, space: SpaceEntry): Promise<Verdict> {
  // "Check again" must see a provider the user has just fixed, not a minute-old list.
  ctx.dashboard.profiles.invalidate();
  const found = await ctx.dashboard.profiles.providerCheck(paseo, { space: space.sync.plan.space?.defaults.agent_profile ?? undefined });
  if (found.problem) return problem(safe(found.problem));
  if (!found.listed) return unknown("Paseo listed no providers, so availability could not be judged.");
  return ok(`«${found.provider}» is available; a task with its own agent profile may use another one.`);
}

/** The forge's own answer about the repository; the host asked is the remote's or the `web_host` set for the line, never one from a plan link. */
async function forge(shell: Shell, remote: string, webHost: string | undefined): Promise<Verdict> {
  const target = targetOf(remote);
  if (!target) return unknown("The remote is not on GitHub or a GitLab instance, so there is no forge to ask: PR/MRs cannot be followed here.");
  const asks: [string, string[]][] =
    target.forge === "github"
      ? [["github.com", ["api", `repos/${target.owner}/${target.name}`]]]
      : [...new Set([target.host, webHost].filter((host): host is string => Boolean(host)))].map((host) => [host, ["api", "--hostname", host, `projects/${encodeURIComponent(target.path)}`]]);
  const command = target.forge === "github" ? "gh" : "glab";
  let why = "";
  let refused = false;
  for (const [host, args] of asks) {
    const result = await shell(command, args, FORGE_MS);
    if (result.code === 0) return ok(`${command} can read the repository on ${host}.`);
    refused ||= REFUSED.test(result.stderr);
    why = safe(result.stderr.trim().split("\n").pop() || "no answer in time");
  }
  return (refused ? problem : unknown)(`${command} could not read the repository: ${why}`);
}

export async function projectReadiness(
  ctx: WriteContext,
  paseo: PaseoApi,
  input: RpcInput<typeof projectsReadinessRpc>,
  shell: Shell = systemShell,
): Promise<Output> {
  const owner = ownerError(ctx);
  if (owner) return { checks: [], error: owner };
  const space = ctx.dashboard.spaces.get(input.space.trim().toUpperCase());
  if (!space) return { checks: [], error: `No space ${input.space}.` };
  const projects = space.sync.plan.space?.projects ?? {};
  if (!Object.hasOwn(projects, input.project)) return { checks: [], error: `${space.record.name} has no line ${input.project}.` };
  const line = projects[input.project]!;
  const asked: [ReadinessCheck, () => Verdict | Promise<Verdict>][] = [
    ["plan", () => planAccess(space)],
    ["mapping", () => mapping(ctx, paseo, space, input.project)],
    ["provider", () => provider(ctx, paseo, space)],
    ["forge", () => forge(shell, line.remote, line.web_host ?? undefined)],
  ];
  const checks = await Promise.all(
    asked.map(async ([check, run]): Promise<Item> => {
      // One failed read says so in its own row and leaves the others.
      const verdict = await Promise.resolve()
        .then(run)
        .catch((error: unknown) => unknown(`Not checked: ${reason(error)}`));
      return { check, ...verdict };
    }),
  );
  return { checks, error: "" };
}
