import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { suggestKey } from "../../shared/projects.ts";
import type { projectsCreateCheckRpc, projectsCreateRpc } from "../../shared/new-project.ts";
import type { SpaceEntry } from "../api/resolve.ts";
import { resolveSpaces, spaceEntries } from "../api/resolve.ts";
import { type WriteContext } from "../api/writes.ts";
import type { PaseoApi } from "../paseo.ts";
import { cliCandidates } from "../runner/stop.ts";
import { git } from "../sync/git.ts";
import { type CommandRunner, systemCommand } from "../tracker/forge.ts";
import { localProjects } from "./local.ts";
import { type LocalProject, normalizeRemote, usableRemote } from "./mapping.ts";
import { addProject } from "./projects.ts";

/**
 * `create_project`: a folder becomes a Paseo project, through Paseo's own `workspaces.open` (the call
 * the app's "Open project" makes), never by editing its files. The folder must sit under the user's
 * Development directory and be a git checkout, or be a missing or empty folder a given URL is cloned
 * into: nothing existing is overwritten, no repository is created on a forge. A folder that already is
 * a Paseo project comes back as it is. With a space, the project is also listed in its space.yaml, so
 * `create_task` can name it.
 */

type Input = RpcInput<typeof projectsCreateRpc>;
type Output = RpcOutput<typeof projectsCreateRpc>;
type Check = RpcOutput<typeof projectsCreateCheckRpc>;

export interface CreateDeps {
  /** The directory every project must be under; default: Development in the home directory. */
  root?: string;
  /** Runs the Paseo CLI, which renames a project (the plugin SDK has no call for it). */
  run?: CommandRunner;
  cli?: string[];
}

const CLONE_MS = 10 * 60_000;
const GIT_MS = 10_000;
const RENAME_MS = 10_000;

interface Plan {
  /** The folder as given, normalized; what Paseo is asked to open. */
  path: string;
  /** The folder with symlinks resolved, for comparing. */
  real: string;
  /** What the project is called; the folder's name when none was asked. */
  name: string;
  named: boolean;
  existing?: LocalProject;
  cloneUrl?: string;
  /** The checkout's origin, or the URL it is cloned from. */
  remote?: string;
  space?: SpaceEntry;
  /** The key the space lists the project under, and whether it already does. */
  key: string;
  listed: boolean;
  /** Why no space takes the project, when none was asked for. */
  spaceNote: string;
}

type Planned = { ok: true; plan: Plan } | { ok: false; error: string };

const no = (error: string): Planned => ({ ok: false, error });

function realOf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** The path with symlinks resolved as far as it exists, so a link cannot lead out of the root. */
function realUpTo(path: string): string {
  let rest = "";
  let head = path;
  while (!existsSync(head) && dirname(head) !== head) {
    rest = rest ? join(basename(head), rest) : basename(head);
    head = dirname(head);
  }
  const base = realOf(head);
  return rest ? join(base, rest) : base;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

async function originOf(ctx: WriteContext, path: string): Promise<string | undefined> {
  const result = await ctx.dashboard.git.run(path, ["remote", "get-url", "origin"], GIT_MS);
  return result.code === 0 && result.stdout.trim() ? result.stdout.trim() : undefined;
}

async function planCreate(ctx: WriteContext, paseo: PaseoApi, input: Input, deps: CreateDeps): Promise<Planned> {
  const root = deps.root ?? join(homedir(), "Development");
  if (!existsSync(root)) return no(`${root} does not exist on this Mac.`);
  const realRoot = realOf(root);
  if (!isAbsolute(input.path)) return no("give an absolute path");
  const path = resolve(input.path);
  const real = realUpTo(path);
  if (real === realRoot || !real.startsWith(realRoot + sep)) return no(`${path} is outside ${root}; projects are only registered below it.`);
  if (/[\u0000-\u001f]/.test(input.name ?? "")) return no("the name has control characters");
  // The Paseo CLI would read a leading dash as an option.
  if (input.name?.trim().startsWith("-")) return no("the name cannot start with a dash");

  const local = await localProjects(paseo, ctx.dashboard.git);
  const existing = local.find((project) => project.rootPath && realOf(project.rootPath) === real);
  const name = input.name?.trim() || existing?.name || basename(path);
  const base = { path, real, name, named: Boolean(input.name?.trim()), key: "", listed: false, spaceNote: "" };

  let remote = existing?.remote;
  let cloneUrl: string | undefined;
  /** The folder already holds the clone of `clone_url`: nothing to clone, only to register. */
  let cloned = false;
  if (!existing) {
    if (input.clone_url) {
      cloneUrl = input.clone_url.trim();
      if (!usableRemote(cloneUrl)) return no(`${JSON.stringify(cloneUrl)} is not a clone URL (https://…, ssh://… or git@host:path).`);
      if (existsSync(path)) {
        if (!isDirectory(path)) return no(`${path} is a file; a clone goes into an empty or missing folder.`);
        if (readdirSync(path).length > 0) {
          // A clone of this very URL that an earlier call finished (or a plugin reload cut short) is the checkout to register.
          const top = await ctx.dashboard.git.run(path, ["rev-parse", "--show-toplevel"], GIT_MS);
          // With a commit: a folder an interrupted or still-running clone left holds only .git and is not registered.
          const whole = top.code === 0 && realOf(top.stdout.trim()) === real && (await ctx.dashboard.git.run(path, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], GIT_MS)).code === 0;
          const origin = whole ? await originOf(ctx, path) : undefined;
          if (!origin || normalizeRemote(origin) !== normalizeRemote(cloneUrl)) {
            return no(`${path} is not empty; a clone goes into an empty or missing folder, nothing is overwritten.`);
          }
          cloned = true;
        }
      }
      remote = cloneUrl;
    } else {
      if (!existsSync(path)) return no(`${path} does not exist; give clone_url to clone a repository there.`);
      if (!isDirectory(path)) return no(`${path} is not a folder.`);
      const top = await ctx.dashboard.git.run(path, ["rev-parse", "--show-toplevel"], GIT_MS);
      if (top.code !== 0 || realOf(top.stdout.trim()) !== real) return no(`${path} is not the top folder of a git checkout.`);
      remote = await originOf(ctx, path);
    }
  }

  // The space: the one asked for, else the only connected one, and only when the project has a remote to be listed by.
  let space: SpaceEntry | undefined;
  let spaceNote = "";
  if (input.space) {
    const found = resolveSpaces(ctx.dashboard, input.space);
    if (!found.ok) return no(found.error);
    space = found.value[0]!;
    if (!remote) return no(`${path} has no origin remote, and a space lists a project by its remote; leave space out, or add a remote first.`);
  } else {
    const all = spaceEntries(ctx.dashboard);
    if (all.length === 1 && remote) space = all[0];
    else spaceNote = !remote ? "no origin remote to list it by" : all.length === 0 ? "no space is connected" : "several spaces are connected: say which";
  }
  let key = "";
  let listed = false;
  if (space && remote) {
    const projects = space.sync.plan.space?.projects ?? {};
    const twin = Object.entries(projects).find(([, project]) => normalizeRemote(project.remote) === normalizeRemote(remote));
    listed = Boolean(twin);
    key = twin ? twin[0] : suggestKey(remote, Object.keys(projects));
  }
  return { ok: true, plan: { ...base, existing, cloneUrl: cloned ? undefined : cloneUrl, remote, space, key, listed, spaceNote } };
}

/** What God Mode reads back to the user before `create_project` runs. */
export async function createCheck(ctx: WriteContext, paseo: PaseoApi, input: Input, deps: CreateDeps = {}): Promise<Check> {
  const planned = await planCreate(ctx, paseo, input, deps);
  if (!planned.ok) return { path: input.path, name: input.name ?? "", space: "", clone: "", error: planned.error };
  const { plan } = planned;
  const clone = plan.existing
    ? `it is a Paseo project already («${plan.existing.name}»), so nothing new is created`
    : plan.cloneUrl
      ? `clone ${plan.cloneUrl} there first`
      : "the existing checkout is used, no clone";
  const space = plan.space
    ? `${plan.space.record.name} (${plan.space.record.key}), as ${plan.key}${plan.listed ? " (already listed)" : ""}`
    : `none (${plan.spaceNote})`;
  return { path: plan.path, name: plan.name, space, clone, error: "" };
}

/** Clones in flight by folder: a second call for the same folder waits for the first instead of cloning again. */
const running = new Map<string, Promise<Output>>();

export async function createProject(ctx: WriteContext, paseo: PaseoApi, input: Input, deps: CreateDeps = {}): Promise<Output> {
  // Looked up before planning: a clone in flight has left the folder half full, which planning would refuse.
  const busy = isAbsolute(input.path) ? running.get(realUpTo(resolve(input.path))) : undefined;
  if (busy) return busy;
  const planned = await planCreate(ctx, paseo, input, deps);
  if (!planned.ok) return failed(input, planned.error);
  const { plan } = planned;
  const raced = running.get(plan.real);
  if (raced) return raced;
  const work = carryOut(ctx, paseo, plan, deps).finally(() => running.delete(plan.real));
  running.set(plan.real, work);
  return work;
}

function failed(input: Input, error: string): Output {
  return { ok: false, project_id: "", name: input.name ?? "", path: input.path, project: "", space: "", existing: false, cloned: false, done: true, note: "", error };
}

async function carryOut(ctx: WriteContext, paseo: PaseoApi, plan: Plan, deps: CreateDeps): Promise<Output> {
  const notes: string[] = [];
  let cloned = false;
  const answer = (found: LocalProject | undefined, error = "", key = ""): Output => ({
    ok: !error,
    project_id: found?.projectId ?? "",
    name: found?.name ?? plan.name,
    path: plan.path,
    project: key,
    space: key && plan.space ? plan.space.record.key : "",
    existing: Boolean(plan.existing),
    cloned,
    done: true,
    note: notes.join(" "),
    error,
  });

  let found = plan.existing;
  if (!found) {
    try {
      if (plan.cloneUrl) {
        await git(ctx.dashboard.git, nearestFolder(plan.path), ["clone", "--quiet", "--", plan.cloneUrl, plan.path], CLONE_MS);
        cloned = true;
      }
      await paseo.workspaces.open({ cwd: plan.path });
    } catch (error) {
      return answer(undefined, `${cloned ? `cloned ${plan.cloneUrl} into ${plan.path}, but Paseo did not open it: ` : ""}${(error as Error).message}`);
    }
    const local = await localProjects(paseo, ctx.dashboard.git);
    ctx.dashboard.updateMapping(local);
    found = local.find((project) => project.rootPath && realOf(project.rootPath) === plan.real);
    if (!found) return answer(undefined, `Paseo opened ${plan.path} but lists no project there.`);
    if (plan.named && plan.name !== found.name) {
      const renamed = await rename(found.projectId, plan.name, deps);
      if (renamed) notes.push(`Could not name it «${plan.name}»: ${renamed} It is «${found.name}» in Paseo.`);
      else found = { ...found, name: plan.name };
    }
  } else {
    // The checkout's remote is known to the dashboard before the space lists it by that remote.
    ctx.dashboard.updateMapping(await localProjects(paseo, ctx.dashboard.git));
    if (plan.named && plan.name !== found.name) notes.push(`It is a Paseo project already, named «${found.name}»; the name was left as it is.`);
  }

  let key = "";
  if (plan.space && plan.remote) {
    if (plan.listed) key = plan.key;
    else {
      const added = await addProject(ctx, { space: plan.space.record.key, key: plan.key, remote: plan.remote });
      if (added.ok) key = added.key;
      else notes.push(`The project is registered in Paseo, but ${plan.space.record.name} does not list it: ${added.error}`);
    }
  } else if (plan.spaceNote) notes.push(`Not listed in a space (${plan.spaceNote}); call again with space to list it.`);
  return answer(found, "", key);
}

/** The deepest folder that exists on the way to `path`: where `git clone` starts. */
function nearestFolder(path: string): string {
  let head = dirname(path);
  while (!existsSync(head) && dirname(head) !== head) head = dirname(head);
  return head;
}

/** Renames through the Paseo CLI; the reason it did not work, or empty. */
async function rename(projectId: string, name: string, deps: CreateDeps): Promise<string> {
  const run = deps.run ?? systemCommand;
  const args = ["project", "rename", projectId, name, ...(process.env.PASEO_HOME ? ["--home", process.env.PASEO_HOME] : [])];
  let tried = "";
  for (const command of deps.cli ?? cliCandidates()) {
    const answer = await run(command, args, homedir(), RENAME_MS);
    if (answer.code === 0) return "";
    const said = (answer.stderr ?? answer.stdout).trim();
    if (/ENOENT|command not found/.test(said)) {
      tried = command;
      continue;
    }
    return `paseo project rename failed: ${said.split("\n")[0] || `exit ${answer.code}`}.`;
  }
  return `the Paseo CLI was not found${tried ? ` (tried ${tried})` : ""}.`;
}
