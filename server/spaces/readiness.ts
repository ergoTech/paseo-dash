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
/** What a CLI says when the forge refused or it cannot ask at all; anything else (offline, time out, a bare 403) judges nothing. */
const REFUSED =
  /not installed|\b(?:401|404)\b|Not Found|Bad credentials|auth login|not logged|Unauthorized|\b403\b\W+Forbidden|Forbidden \(HTTP 403\)|OAuth App access restrictions|IP allow list|forbids access via|Resource not accessible by|SAML enforcement|insufficient[_ ]scope|Must have (?:admin|push) (?:rights|access)/i;
/** A limit or something between here and the forge: it judges nothing, whatever status comes with it. */
const NOT_JUDGED = /rate.?limit|abuse detection|too many requests|\b429\b|temporar|captcha|cloudflare|proxy/i;

const ok = (detail: string): Verdict => ({ state: "ok", detail });
const problem = (detail: string): Verdict => ({ state: "problem", detail });
const unknown = (detail: string): Verdict => ({ state: "unknown", detail });
const reason = (error: unknown): string => safe(String((error as Error)?.message ?? error));

function planAccess(space: SpaceEntry): Verdict {
  const { error, pending, lastFetchOk, lastPushOk } = space.sync.state;
  const waiting = pending ? ` ${pending} change(s) wait to be pushed.` : "";
  if (error) return problem(`The last sync of the plan repository failed: ${safe(error)}.${waiting}`);
  if (!lastFetchOk) return unknown(`The plan repository has not been read since the plugin started.${waiting}`);
  const pushed = lastPushOk ? `, last pushed ${lastPushOk}` : "; no push since the plugin started, so write access is not confirmed";
  // A push rejected until its deadline leaves no error: an earlier push does not confirm the changes still unsent.
  return (pending ? unknown : ok)(`Last read ${lastFetchOk}${pushed}.${waiting}`);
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

/** One failed ask: whether it is a refusal, and the line that says so, both from the same answer. */
function failure(stderr: string): { refused: boolean; why: string } {
  const said = stderr.trim().split("\n");
  // URLs and the organisation names GitHub quotes are left out of the judging: "auth-proxy", "cloudflare" or "api-404" say nothing.
  const judged = (pattern: RegExp) => (line: string) => pattern.test(line.replace(/https?:\/\/\S+|`[\w.-]+`|'[^']*'(?= organization)/g, ""));
  const limit = said.find(judged(NOT_JUDGED));
  const evidence = limit === undefined ? said.find(judged(REFUSED)) : undefined;
  const line = evidence ?? limit ?? said.at(-1);
  return { refused: evidence !== undefined, why: safe(line || "no answer in time") };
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
  const failed: (ReturnType<typeof failure> & { host: string })[] = [];
  for (const [host, args] of asks) {
    const result = await shell(command, args, FORGE_MS);
    if (result.code === 0) return ok(`${command} can read the repository on ${host}.`);
    failed.push({ host, ...failure(result.stderr) });
  }
  const attempts = failed.map((f) => `on ${f.host}: ${f.why}`).join("; ");
  return (failed.some((f) => f.refused) ? problem : unknown)(`${command} could not read the repository ${attempts}`);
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
