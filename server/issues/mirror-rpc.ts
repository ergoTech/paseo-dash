import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { issueKey, type issuesMirrorReadRpc, type issuesMirrorSetRpc } from "../../shared/issues.ts";
import { resolveCreateSpace } from "../api/resolve.ts";
import { ownerError, type WriteContext } from "../api/writes.ts";
import { IssueWriter } from "./forge-write.ts";
import { destinationsOf, mirrorMarker, scopeOf } from "./mirror.ts";

/**
 * Settings → a space → "Mirror issues" (09-forge-issues.md, the mirror): this machine's switch and
 * what the mirror did. Not described to God Mode: it is a setting, and turning it on makes every
 * accepted task an issue other people see.
 */

type Read = RpcOutput<typeof issuesMirrorReadRpc>;

export async function readMirror(ctx: WriteContext, input: RpcInput<typeof issuesMirrorReadRpc>): Promise<Read> {
  const empty: Read = { on: false, mirrored: 0, waiting: 0, problems: [], paused: [], read_only: [], held: [], collisions: [], repositories: [], revision: "", error: "" };
  const owner = ownerError(ctx);
  if (owner) return { ...empty, error: owner };
  const found = resolveCreateSpace(ctx.dashboard, input.space);
  if (!found.ok) return { ...empty, error: found.error };
  const space = found.value;
  const key = space.record.key;
  const mirror = ctx.dashboard.mirror;
  const store = ctx.dashboard.mirrorStore;
  // A repository found read-only shows as such at once, not when its records are next tried. Read
  // beside the visibility reads below, so the two never add up against Paseo's 30 seconds.
  const learning = store?.on(key) ? mirror.learnAccess({ key, sync: space.sync }) : Promise.resolve();
  if (!input.visibility) await learning;
  const status = mirror.status({ key, sync: space.sync });
  const answer: Read = { ...empty, on: store?.on(key) ?? false, ...status };
  if (!input.visibility) return answer;
  const writer = new IssueWriter(ctx.dashboard.forge, ctx.dashboard.dataDir);
  const records = store?.records(key) ?? [];
  const own = new Set(records.map((r) => issueKey(r.url)));
  // A create of this machine whose answer was lost has no URL yet; its marker says whose it is.
  const creating = new Set(records.filter((r) => r.state === "creating").map((r) => mirrorMarker(r.space, r.task)));
  // Only reads of the forge, and nothing of the plan or mirror.json changes. In parallel, so a few
  // slow forges still answer within Paseo's 30 seconds.
  const [read] = await Promise.all([
    Promise.all(
      destinationsOf(space.sync.plan, records).map(async ({ repo, projects }) => {
        const [known, marked] = await Promise.all([mirror.destination(repo), writer.marked(repo, `<!-- paseo-dashboard mirror ${key}/`)]);
        const others = marked.ok ? marked.value.filter(({ url, last }) => !own.has(issueKey(url)) && !creating.has(last)).length : undefined;
        return { repo, projects, known, others };
      }),
    ),
    learning,
  ]);
  const repositories = read.map(({ repo, projects, known, others }) => ({
    project: projects.join(", "),
    repository: `${repo.host}/${repo.repo}`,
    visibility: known.visibility,
    note: known.note,
    write: known.write,
    ...(others === undefined ? {} : { others }),
  }));
  // The status again: what the access reads beside these learned.
  return { ...answer, ...mirror.status({ key, sync: space.sync }), repositories, revision: scopeOf(read).revision };
}

type Switch = RpcOutput<typeof issuesMirrorSetRpc>;

export function setMirror(ctx: WriteContext, input: RpcInput<typeof issuesMirrorSetRpc>): Switch {
  const owner = ownerError(ctx);
  if (owner) return { ok: false, on: false, error: owner };
  const found = resolveCreateSpace(ctx.dashboard, input.space);
  if (!found.ok) return { ok: false, on: false, error: found.error };
  const key = found.value.record.key;
  const store = ctx.dashboard.mirrorStore;
  if (!store) return { ok: false, on: false, error: "Paseo Dash has not started" };
  const refuse = (why: string): Switch => ({ ok: false, on: store.on(key), error: why });
  let destinations: Record<string, string> | undefined;
  if (input.on) {
    if (!input.confirmed) {
      return refuse(
        "Not turned on: confirm first. Every accepted task of the space becomes an issue in its project's repository, with its brief as the issue's text (public in a public repository), and only one machine should mirror a space.",
      );
    }
    // What was previewed must be what is confirmed: the same repositories, visibility and access.
    const read = destinationsOf(found.value.sync.plan, store.records(key)).map(({ repo }) => ({ repo, known: ctx.dashboard.mirror.known(repo) }));
    const scope = read.every((d) => d.known) ? scopeOf(read as Parameters<typeof scopeOf>[0]) : undefined;
    if (!scope || scope.revision !== input.preview) return refuse("Not turned on: preview the repositories and their visibility first (they may have changed since), then confirm.");
    destinations = scope.approved;
  }
  try {
    store.setOn(key, input.on, (ctx.now ?? (() => new Date()))().toISOString(), destinations);
  } catch (error) {
    return refuse(`not saved: ${String((error as Error)?.message ?? error)}`);
  }
  if (input.on) void ctx.dashboard.mirror.pass().catch(() => undefined);
  return { ok: true, on: input.on, error: "" };
}
