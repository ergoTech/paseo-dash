import { existsSync } from "node:fs";
import { z } from "zod";
import { CARD_PRS_LISTED, type CardPrsView } from "../../shared/card-prs.ts";
import { closed, type Task } from "../../shared/model.ts";
import type { SpaceEntry } from "../api/resolve.ts";
import { readJsonFile, writeJsonFile } from "../json-file.ts";
import type { PaseoApi } from "../paseo.ts";
import { tieIndex, type Way } from "../reconcile/ties.ts";
import { trunkNames } from "../runner/branch.ts";
import type { CardPr, RunRecord, RunStore, SubCheckout } from "../runner/runs.ts";
import { type LocalProject, normalizeRemote, usableRemote } from "../spaces/mapping.ts";
import { type GitRunner, SAFE_BRANCH } from "../sync/git.ts";
import { PARENT_AGENT_LABEL } from "../wait.ts";
import { cardTies, PR_LIKE, prPage, urlIn } from "./card-ties.ts";
import { type PrDetails, prDetails } from "./details.ts";
import { type ForgeCli, type ForgePr, forgeOf, prKey } from "./forge.ts";

/**
 * A card's PR/MRs in every repository its work reaches (03-model.md, PR/MRs across repositories). A
 * run often does part of its work outside its card's project, by itself or through sub-agents, so the
 * card's project alone cannot say what is merged. Read here:
 * - every project of the card's space mapped on this machine, every repository a sub-agent of the run
 *   worked in (Paseo's child agents, archived ones too; what was seen is kept in runs.json), and the
 *   one a link of the card or its run's report names, when Paseo has a project of it here;
 * - in each, the open PR/MRs and the latest merged ones, shared by the cards, and when a list is cut
 *   short of the run's start, the card's own branches and id are asked for;
 * - each PR/MR tied to the card (card-ties.ts), in full: state, draft, checks.
 * Reads happen in the background and are kept in memory; an RPC waits a bounded time for one.
 *
 * Two invariants hold, since a card closes on these readings: a PR/MR seen open stays open here until
 * a forge says otherwise, also when its repository cannot be read any more; and a reading says what it
 * could not cover (`unread`, asked again soon; `blind`, which waiting does not change), where either
 * holds a closing. Only a repository that never answered on this machine and shows no work of the card
 * is just noted (`notes`): it would otherwise hold every card of the space for good.
 */

export type { CardPr } from "../runner/runs.ts";
export type CardPrState = CardPr["state"];

export interface CardPrReading {
  /** The run it was read for: a reading of an earlier run is not shown. */
  run: string;
  /** What it was read for (the run, its branch, the links): another value makes the reading old. */
  key: string;
  at: string;
  prs: CardPr[];
  /** What could not be read now: some PR/MR of the card may be missing. */
  unread: string[];
  /** What is not read as things stand, work of the card possibly there: waiting does not help. */
  blind: string[];
  /** What is not read and shows no work of the card: said, and holds nothing. */
  notes: string[];
  /**
   * URLs of entries kept from an earlier reading because their repository is not looked at now. For
   * what the result and acceptance reads show only: closing and reconciling do not read it.
   */
  cached?: string[];
  /** The `unread` sentences that are about one PR/MR's own page, by its `prKey`. */
  failed?: Record<string, string>;
}

export const isOpenPr = (pr: Pick<CardPr, "state">): boolean => pr.state === "open" || pr.state === "draft";

/**
 * Merged into another branch than the one its repository merges into, and not carried there since: a
 * later merge of that branch (a run's own PR/MR after its sub-agent's) takes it along.
 */
export function offTarget(pr: CardPr, all: readonly CardPr[], seen: ReadonlySet<CardPr> = new Set()): boolean {
  if (pr.state !== "merged" || !pr.target || !pr.base || pr.base === pr.target) return false;
  const trail = new Set([...seen, pr]);
  return !all.some((next) => !trail.has(next) && next.repo === pr.repo && next.state === "merged" && next.head === pr.base && next.mergedAt >= pr.mergedAt && !offTarget(next, all, trail));
}

/** The merged and the open PR/MRs; closed ones are shown and not counted. */
export function split(prs: readonly CardPr[]): { merged: CardPr[]; open: CardPr[]; total: number } {
  const merged = prs.filter((pr) => pr.state === "merged");
  const open = prs.filter(isOpenPr);
  return { merged, open, total: merged.length + open.length };
}

/** Part of the card's work is merged and part is still open. */
export function isPartial(reading: Pick<CardPrReading, "prs"> | undefined): boolean {
  const { merged, open } = split(reading?.prs ?? []);
  return merged.length > 0 && open.length > 0;
}

/** Names a sentence lists; the rest are counted. */
const NAMED = 4;

export function names(prs: readonly CardPr[], state = false): string {
  const shown = prs.slice(0, NAMED).map((pr) => (state && pr.state === "draft" ? `${pr.name} (draft)` : pr.name));
  return `${shown.join(", ")}${prs.length > NAMED ? ` and ${prs.length - NAMED} more` : ""}`;
}

/** "partial merge: 1 of 4 PR/MRs merged (acme/gateway!6); still open: !12 (draft), …"; "" when it is not partial. */
export function partialText(reading: Pick<CardPrReading, "prs"> | undefined): string {
  if (!isPartial(reading)) return "";
  const { merged, open, total } = split(reading!.prs);
  return `partial merge: ${merged.length} of ${total} PR/MRs merged (${names(merged)}); still open: ${names(open, true)}`;
}

/** Whether a reading says more than the card's own single PR/MR, which the other reads name already. */
export const spreads = (reading: Pick<CardPrReading, "prs"> | undefined): boolean => Boolean(reading && (reading.prs.some((pr) => !pr.home) || reading.prs.length > 1));

const ORDER: Record<CardPrState, number> = { open: 0, draft: 1, merged: 2, closed: 3 };

/** Open first, then drafts, merged and closed; the card's own project before the others. */
export const inOrder = (prs: readonly CardPr[]): CardPr[] =>
  [...prs].sort((a, b) => ORDER[a.state] - ORDER[b.state] || Number(b.home) - Number(a.home) || a.name.localeCompare(b.name));

/** The reading as `tasks.get`, `tasks.result` and the task screen show it; undefined when it adds nothing. */
export function cardPrsView(reading: CardPrReading | undefined): CardPrsView | undefined {
  if (!reading || !spreads(reading)) return undefined;
  const { merged, total } = split(reading.prs);
  const list = inOrder(reading.prs);
  const missing = [...reading.unread, ...reading.blind, ...reading.notes];
  return {
    summary: `${merged.length} of ${total} merged`,
    merged: merged.length,
    total,
    list: list.slice(0, CARD_PRS_LISTED).map((pr) => ({ pr: pr.name, url: pr.url, state: pr.state, checks: pr.checks?.state ?? "" })),
    ...(list.length > CARD_PRS_LISTED ? { more: list.length - CARD_PRS_LISTED } : {}),
    ...(missing.length ? { unread: cut(`${missing[0]}${missing.length > 1 ? ` (+${missing.length - 1})` : ""}`, 200) } : {}),
  };
}

const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/**
 * Why the card does not count as merged, so nothing closes it by itself: a PR/MR of it still open, one
 * of another repository merged past its target branch (the card's own project is judged by its own
 * rules), or something not read. Undefined when none of that holds.
 */
export function notAllMerged(reading: CardPrReading | undefined): string | undefined {
  if (!reading) return "its PR/MRs in the space's repositories are not read yet";
  const partial = partialText(reading);
  if (partial) return partial;
  const { open } = split(reading.prs);
  if (open.length) return `still open: ${names(open, true)}`;
  const off = reading.prs.find((pr) => !pr.home && offTarget(pr, reading.prs));
  if (off) return `${off.name} was merged into ${off.base}, not ${off.target}`;
  const missing = reading.unread[0] ?? reading.blind[0];
  return missing ? `not every PR/MR of it could be read: ${missing}` : undefined;
}

export interface CardPrOptions {
  spaces: () => SpaceEntry[];
  projectRoot: (projectId: string) => string | undefined;
  /** This machine's Paseo projects as last read. */
  localProjects: () => LocalProject[];
  runs: () => RunStore | undefined;
  paseo: () => PaseoApi | undefined;
  forge: ForgeCli;
  git: GitRunner;
  /** What the run's tracker last saw of a card's PR/MR. */
  seen: (taskId: string) => { run_id: string; url: string } | undefined;
  /**
   * Whether a card without a run is read too: one this machine may close by rule, which an open PR/MR
   * naming it elsewhere has to hold.
   */
  also?: (space: SpaceEntry, task: Task) => boolean;
  /** The file that remembers which repositories ever answered, over restarts. */
  answeredIn?: string;
  /** Whether this machine's project checkouts are known yet. */
  ready?: () => boolean;
  now?: () => Date;
  /** A reading older than this is read again. */
  freshMs?: number;
  everyMs?: number;
  log?: (message: string) => void;
}

interface Repo {
  remote: string;
  webHost?: string;
  root: string;
  project: string;
  home: boolean;
  trunks: Set<string>;
  target: string;
  subBranches: Set<string>;
  path: string;
}

interface Listing {
  prs: ForgePr[] | undefined;
  /** The forge had more than were listed: PR/MRs older than `since` may be missing. */
  cut: boolean;
  since: string;
}

const FRESH_MS = 3 * 60_000;
const RETRY_MS = 60_000;
const EVERY_MS = 5 * 60_000;
/** How long one repository's lists serve the cards read after one another. */
const LIST_MS = 2 * 60_000;
/** How long a branch listing or search of one card's id serves: only old cards in busy repositories ask. */
const ASKED_MS = 15 * 60_000;
/** A merged PR/MR's page changes little: read again only this often. */
const MERGED_MS = 30 * 60_000;
const OPEN_MS = 60_000;
const LIST_MAX = 100;
const PRS_MAX = 30;
const LINKS_READ = 5;
/** Forge calls under way at once, however many cards are asked about. */
const CALLS = 4;
/** Sub-agents followed per run, and the checkouts it keeps; past either the reading says so. */
const AGENTS_MAX = 200;
const AGENTS_PAGE = 50;
const CHECKOUTS = 50;
const GIT_MS = 5_000;

/** A remote that is a directory of this machine, or none: no forge, so no PR/MR. */
const localRemote = (remote: string) => remote === "" || /^(?:file:|\/|\.|~)/i.test(remote);
/** A remote a forge CLI can ask about: a network one. */
const forgeRemote = (remote: string) => usableRemote(remote) && !localRemote(remote);

/** One repository's list as the memory of answers names it. */
const answerId = (remote: string, state: "open" | "merged") => `${normalizeRemote(remote).toLowerCase()} ${state}`;
const answeredSchema = z.object({ version: z.literal(1), lists: z.array(z.string()) });

/** What a reading could not cover, by what it holds. */
type Gaps = Pick<CardPrReading, "unread" | "blind" | "notes">;

export class CardPrTracker {
  private readonly options: CardPrOptions;
  private readonly readings = new Map<string, CardPrReading>();
  private readonly reading = new Map<string, Promise<CardPrReading | undefined>>();
  private readonly lists = new Map<string, { at: number; list: Promise<Listing> }>();
  private readonly asked = new Map<string, { at: number; answer: Promise<ForgePr[] | undefined> }>();
  /** Repository lists that ever answered here, as `answeredIn` keeps them; read at first use. */
  private answeredLists: Set<string> | undefined;
  private readonly details = new Map<string, { at: number; read: PrDetails }>();
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private passing = false;
  private stopped = false;
  /** Moves when a reading changes what a screen shows (server/changes.ts). */
  revision = 0;
  private readonly shown = new Map<string, string>();

  constructor(options: CardPrOptions) {
    this.options = options;
  }

  private time(): number {
    return (this.options.now ?? (() => new Date()))().getTime();
  }

  private log(message: string): void {
    this.options.log?.(message);
  }

  start(): void {
    this.stopped = false;
    if (this.timer) return;
    void this.pass().catch(() => undefined);
    this.timer = setInterval(() => void this.pass().catch(() => undefined), this.options.everyMs ?? EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Whether the card is read: one with a run, whose PR/MRs may reach other repositories, or one asked for by `also`. */
  wants(space: SpaceEntry, task: Task): boolean {
    return Boolean(task.run_id) || Boolean(this.options.also?.(space, task));
  }

  /**
   * Whether the card may have a PR/MR beside the one at `url`, for a reading that is late to be worth
   * saying: another repository in the space, a sub-agent's checkout, or another PR/MR named or read.
   */
  reaches(space: SpaceEntry, task: Task, url: string): boolean {
    const run = this.run(task);
    const known = [task.run_pr, run?.reportedPr, ...task.links.filter((link) => PR_LIKE.test(link)), ...(this.latest(space, task)?.prs ?? run?.cardPrs ?? []).map((pr) => pr.url)];
    return (
      Object.keys(space.sync.plan.space?.projects ?? {}).length > 1 ||
      Boolean(run?.subCheckouts?.length) ||
      known.some((other) => Boolean(other) && prKey(prPage(other!)) !== prKey(url))
    );
  }

  /** Every open card it wants, one at a time. */
  async pass(): Promise<void> {
    if (this.passing || this.stopped || this.options.ready?.() === false) return;
    this.passing = true;
    try {
      const known = new Set<string>();
      for (const space of this.options.spaces()) {
        for (const { entity } of [...space.sync.plan.entities.values()]) {
          if (this.stopped) return;
          if (entity.type !== "task") continue;
          known.add(this.id(space, entity));
          if (closed(entity) || !this.wants(space, entity)) continue;
          if (!this.fresh(space, entity)) await this.read(space, entity);
        }
      }
      for (const id of [...this.readings.keys()]) if (!known.has(id)) this.readings.delete(id);
    } finally {
      this.passing = false;
    }
  }

  private id(space: SpaceEntry, task: Task): string {
    return `${space.record.key}:${task.id}`;
  }

  private key(space: SpaceEntry, task: Task): string {
    const projects = space.sync.plan.space?.projects ?? {};
    const seen = this.options.seen(task.id);
    return JSON.stringify([
      task.run_id,
      task.project,
      task.base,
      task.run_branch,
      task.run_pr,
      task.links.filter((link) => PR_LIKE.test(link)),
      Object.entries(projects).map(([key, p]) => [key, p.remote, p.trunk, space.record.mapping[key]]),
      seen?.run_id === task.run_id ? seen?.url : "",
      this.run(task)?.reportedPr,
    ]);
  }

  private run(task: Task): RunRecord | undefined {
    const run = task.run_id ? this.options.runs()?.runs.get(task.run_id) : undefined;
    return run?.task === task.id ? run : undefined;
  }

  /**
   * The last reading of the card's run, whatever changed since: what screens and judgements use while a
   * new one is made. A closing asks for a new one (`readAnew`) and stands on nothing older.
   */
  latest(space: SpaceEntry, task: Task): CardPrReading | undefined {
    const found = this.readings.get(this.id(space, task));
    return found && found.run === (task.run_id ?? "") && this.wants(space, task) ? found : undefined;
  }

  /** Whether the last reading was made for the card as it is and recently enough to need no new one. */
  fresh(space: SpaceEntry, task: Task): CardPrReading | undefined {
    const found = this.latest(space, task);
    if (!found || found.key !== this.key(space, task)) return undefined;
    const limit = this.options.freshMs ?? FRESH_MS;
    return this.time() - Date.parse(found.at) < (found.unread.length ? Math.min(RETRY_MS, limit) : limit) ? found : undefined;
  }

  /** The last reading, with a new one started in the background when it is old and the tracker runs; reads never wait on it. */
  peek(space: SpaceEntry, task: Task): CardPrReading | undefined {
    if (!this.stopped && this.timer && !this.fresh(space, task)) void this.read(space, task);
    return this.latest(space, task);
  }

  /**
   * A fresh reading, else one made now and waited for at most `waitMs`; the last one when it is late.
   * `whole`: one that could not read everything is made again now, however fresh.
   */
  async within(space: SpaceEntry, task: Task, waitMs: number, whole = false): Promise<CardPrReading | undefined> {
    const found = this.fresh(space, task);
    if (found && !(whole && found.unread.length)) return found;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), waitMs)));
    await Promise.race([this.read(space, task), late]).finally(() => clearTimeout(timer));
    return this.latest(space, task);
  }

  /**
   * A reading that begins now and asks the forge again for whatever was asked more than `olderThanMs`
   * ago: with 0, what a closing stands on. Undefined when none could be made.
   */
  async readAnew(space: SpaceEntry, task: Task, olderThanMs = 0): Promise<CardPrReading | undefined> {
    const id = this.id(space, task);
    // One already going on may have begun before what asks: it is waited out, never joined.
    for (let running = this.reading.get(id); running; running = this.reading.get(id)) await running;
    return this.read(space, task, this.time() - olderThanMs);
  }

  /**
   * Reads a card's PR/MRs now; a read of the same card already going on is shared. Answers the forge
   * gave before `notBefore` are asked again. Undefined when it cannot start or failed.
   */
  read(space: SpaceEntry, task: Task, notBefore = Number.NEGATIVE_INFINITY): Promise<CardPrReading | undefined> {
    if (this.stopped || !this.wants(space, task) || this.options.ready?.() === false) return Promise.resolve(undefined);
    const id = this.id(space, task);
    const running = this.reading.get(id);
    if (running) return running;
    const read = this.gather(space, task, notBefore)
      .then((reading) => {
        if (!reading || this.stopped) return undefined;
        this.readings.set(id, reading);
        const shown = JSON.stringify([reading.prs.map((pr) => [pr.url, pr.state, pr.checks?.state]), reading.unread, reading.blind, reading.cached]);
        if (this.shown.get(id) !== shown) {
          this.shown.set(id, shown);
          this.revision += 1;
        }
        return reading;
      })
      .catch((error: unknown) => {
        this.log(`PR/MRs of ${task.id}: ${String((error as Error)?.message ?? error)}`);
        return undefined;
      })
      .finally(() => this.reading.delete(id));
    this.reading.set(id, read);
    return read;
  }

  private answered(): Set<string> {
    if (this.answeredLists) return this.answeredLists;
    const path = this.options.answeredIn;
    const read = path ? readJsonFile(path, answeredSchema, () => ({ version: 1 as const, lists: [] })) : undefined;
    if (read?.movedAside) this.log(`${path} could not be read and was moved to ${read.movedAside}`);
    return (this.answeredLists = new Set(read?.value.lists));
  }

  private noteAnswer(list: string): void {
    const answered = this.answered();
    if (answered.has(list)) return;
    answered.add(list);
    const path = this.options.answeredIn;
    if (!path) return;
    try {
      writeJsonFile(path, { version: 1, lists: [...answered].sort() });
    } catch (error) {
      this.log(`${path} could not be written: ${String((error as Error)?.message ?? error)}`);
    }
  }

  /** One forge call, at most CALLS at once. */
  private async call<T>(work: () => Promise<T>): Promise<T> {
    while (this.active >= CALLS) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active += 1;
    try {
      return await work();
    } finally {
      this.active -= 1;
      this.waiting.shift()?.();
    }
  }

  /**
   * The checkouts sub-agents of the run worked in, those seen before included: Paseo forgets an agent
   * and its workspace, the card's work stays.
   */
  private async checkouts(run: RunRecord | undefined, gaps: Gaps): Promise<SubCheckout[]> {
    const known = run?.subCheckouts ?? [];
    const paseo = this.options.paseo();
    if (!run?.agentId || !paseo) return this.limited(known, Boolean(run?.subAgentsCut), gaps);
    let agentsCut = Boolean(run.subAgentsCut);
    const idOf = (c: SubCheckout) => `${c.projectId}\n${c.root}\n${c.branch}`;
    const found = new Map(known.map((c) => [idOf(c), c]));
    const visited = new Set([run.agentId]);
    const parents = [run.agentId];
    try {
      while (parents.length) {
        const parent = parents.shift()!;
        let cursor: string | undefined;
        do {
          const listed = (await paseo.agents.list({ filter: { labels: { [PARENT_AGENT_LABEL]: parent }, includeArchived: true, includeBackground: true }, page: { limit: AGENTS_PAGE, ...(cursor ? { cursor } : {}) } } as never)) as {
            entries?: {
              agent?: { id?: string };
              project?: { projectKey?: string; checkout?: { isGit?: boolean; currentBranch?: string | null; worktreeRoot?: string | null; mainRepoRoot?: string | null; isPaseoOwnedWorktree?: boolean } } | null;
            }[];
            pageInfo?: { nextCursor?: string | null };
          };
          for (const { agent, project } of listed.entries ?? []) {
            if (!agent?.id || visited.has(agent.id)) continue;
            visited.add(agent.id);
            parents.push(agent.id);
            const checkout = project?.checkout;
            const branch = checkout?.currentBranch;
            if (!checkout?.isGit || !branch || !SAFE_BRANCH.test(branch)) continue;
            // A worktree of its own only: the main checkout stands on whatever its owner left there.
            const own = checkout.isPaseoOwnedWorktree || Boolean(checkout.worktreeRoot && checkout.mainRepoRoot && checkout.worktreeRoot !== checkout.mainRepoRoot);
            if (!own) continue;
            const sub: SubCheckout = { projectId: project?.projectKey ?? "", root: checkout.mainRepoRoot ?? "", branch };
            const before = found.get(idOf(sub));
            // Its remote is kept while it can be read: the checkout may be gone by the next reading.
            const remote = before?.remote ?? (await this.remoteOf(sub));
            found.set(idOf(sub), { ...sub, ...(remote === undefined ? {} : { remote }) });
          }
          cursor = listed.pageInfo?.nextCursor ?? undefined;
        } while (cursor && visited.size <= AGENTS_MAX);
        if (visited.size > AGENTS_MAX) {
          agentsCut = true;
          break;
        }
      }
    } catch (error) {
      gaps.unread.push(`the sub-agents of the run could not be listed: ${String((error as Error)?.message ?? error)}`);
    }
    // All of them are kept: what is past the limit stays said after Paseo forgot those agents.
    const all = [...found.values()];
    if (JSON.stringify(all) !== JSON.stringify(known) || agentsCut !== Boolean(run.subAgentsCut)) {
      run.subCheckouts = all;
      if (agentsCut) run.subAgentsCut = true;
      this.options.runs()?.save();
    }
    return this.limited(all, agentsCut, gaps);
  }

  private limited(all: SubCheckout[], agentsCut: boolean, gaps: Gaps): SubCheckout[] {
    if (agentsCut) gaps.blind.push(`only ${AGENTS_MAX} of the run's sub-agents are looked at`);
    if (all.length > CHECKOUTS) gaps.blind.push(`only ${CHECKOUTS} of the ${all.length} checkouts of the run's sub-agents are looked at`);
    return all.slice(0, CHECKOUTS);
  }

  private local(sub: SubCheckout): LocalProject | undefined {
    const projects = this.options.localProjects();
    return projects.find((p) => p.projectId === sub.projectId) ?? projects.find((p) => p.rootPath === sub.root);
  }

  /** A checkout's origin: "" when its repository has none, undefined when it cannot be told. */
  private async remoteOf(sub: SubCheckout): Promise<string | undefined> {
    const local = this.local(sub);
    if (local?.remote) return local.remote;
    const root = local?.rootPath ?? sub.root;
    if (!root || !existsSync(root)) return undefined;
    const result = await this.options.git.run(root, ["remote", "get-url", "origin"], GIT_MS).catch(() => undefined);
    if (!result || result.timedOut) return undefined;
    if (result.code === 0) return result.stdout.trim();
    return /no such remote/i.test(result.stderr) ? "" : undefined;
  }

  /** The repositories to look in: the space's projects mapped here, the sub-agents' ones, and the named URLs'. */
  private async repos(space: SpaceEntry, task: Task, checkouts: SubCheckout[], named: string[], gaps: Gaps): Promise<Repo[]> {
    const repos = new Map<string, Repo>();
    const add = async (remote: string, root: string, project: string, webHost: string | undefined, trunk: string | undefined): Promise<Repo> => {
      const normal = normalizeRemote(remote);
      let repo = repos.get(normal.toLowerCase());
      if (!repo) {
        const home = project !== "" && project === task.project;
        const given = [home ? task.base : undefined, trunk];
        const trunks = await trunkNames(this.options.git, root, given).catch(() => given.filter((name): name is string => Boolean(name)));
        repo = {
          remote,
          ...(webHost ? { webHost } : {}),
          root,
          project,
          home,
          trunks: new Set([...trunks, "main", "master"]),
          target: trunks[0] ?? "",
          subBranches: new Set(),
          path: normal.slice(normal.indexOf("/") + 1),
        };
        repos.set(normal.toLowerCase(), repo);
      }
      return repo;
    };
    const projects = Object.entries(space.sync.plan.space?.projects ?? {});
    // The card's own project first: two keys of one repository then read as its own.
    projects.sort(([a], [b]) => Number(b === task.project) - Number(a === task.project));
    for (const [key, project] of projects) {
      const projectId = space.record.mapping[key];
      const root = projectId ? this.options.projectRoot(projectId) : undefined;
      if (root) await add(project.remote, root, key, project.web_host, project.trunk);
    }
    for (const sub of checkouts) {
      const remote = sub.remote ?? (await this.remoteOf(sub));
      // A repository without a remote, or with one on this machine only, can hold no PR/MR.
      if (remote !== undefined && localRemote(remote)) continue;
      // An SSH alias without a user, say: a forge may well serve it, and nothing here can tell which.
      if (remote && !forgeRemote(remote)) {
        gaps.blind.push(`the repository of a sub-agent's branch ${sub.branch} has a remote that names no forge here (${cut(remote, 60)})`);
        continue;
      }
      const root = this.local(sub)?.rootPath ?? sub.root;
      if (!remote || !root || !existsSync(root)) {
        gaps.blind.push(`the repository of a sub-agent's branch ${sub.branch} is not here any more, so it is not read`);
        continue;
      }
      (await add(remote, root, "", undefined, undefined)).subBranches.add(sub.branch);
    }
    for (const url of named) {
      if ([...repos.values()].some((repo) => urlIn(url, repo))) continue;
      const local = this.options.localProjects().find((p) => p.remote && p.rootPath && forgeRemote(p.remote) && urlIn(url, { remote: p.remote, project: "" }));
      if (local) await add(local.remote!, local.rootPath!, "", undefined, undefined);
    }
    return [...repos.values()];
  }

  private list(repo: Repo, state: "open" | "merged", notBefore: number): Promise<Listing> {
    const id = `${repo.root}\n${repo.remote}\n${state}`;
    const known = this.lists.get(id);
    if (known && this.time() - known.at < LIST_MS && known.at >= notBefore) return known.list;
    const list = this.call(async (): Promise<Listing> => {
      let count = 0;
      const options = { max: LIST_MAX, listed: (n: number) => (count = n) };
      const prs = state === "open" ? await this.options.forge.open(repo.root, repo.remote, options) : await this.options.forge.merged(repo.root, repo.remote, options);
      const cut = count >= LIST_MAX;
      // GitLab lists merges by merge time, GitHub by creation: the oldest of that says how far back it goes.
      const times = (prs ?? []).map((pr) => (forgeOf(repo.remote) === "gitlab" ? pr.mergedAt : pr.createdAt) ?? "").filter(Boolean);
      if (prs) this.noteAnswer(answerId(repo.remote, state));
      return { prs, cut, since: cut ? (times.sort()[0] ?? new Date(this.time()).toISOString()) : "" };
    });
    this.lists.set(id, { at: this.time(), list });
    // A forge that did not answer is asked again by the next read.
    void list.then(
      (answer) => (answer.prs ? undefined : this.lists.delete(id)),
      () => this.lists.delete(id),
    );
    return list;
  }

  /** One card's own question of a repository, its answer kept for a while. */
  private ask(id: string, notBefore: number, work: () => Promise<ForgePr[] | undefined>): Promise<ForgePr[] | undefined> {
    const known = this.asked.get(id);
    if (known && this.time() - known.at < ASKED_MS && known.at >= notBefore) return known.answer;
    const answer = this.call(work);
    this.asked.set(id, { at: this.time(), answer });
    void answer.then(
      (prs) => (prs ? undefined : this.asked.delete(id)),
      () => this.asked.delete(id),
    );
    return answer;
  }

  /**
   * The PR/MRs of one repository that may be the card's. What it does not answer holds a closing when
   * the repository shows work of the card (`involved`) or ever answered on this machine.
   */
  private async candidates(repo: Repo, task: Task, involved: boolean, notBefore: number, gaps: Gaps): Promise<ForgePr[]> {
    const [open, merged] = await Promise.all([this.list(repo, "open", notBefore), this.list(repo, "merged", notBefore)]);
    const missed = (what: string, state: "open" | "merged") => {
      if (involved || this.answered().has(answerId(repo.remote, state))) gaps.unread.push(what);
      else gaps.notes.push(what);
    };
    if (!open.prs) missed(`the open PR/MRs of ${repo.path} could not be listed`, "open");
    if (!merged.prs) missed(`the merged PR/MRs of ${repo.path} could not be listed`, "merged");
    const found = [...(open.prs ?? []), ...(merged.prs ?? [])];
    // A list cut short of the run's start may miss the card's own: its branches and id are asked for.
    const started = task.run_started ?? task.created ?? "";
    const oldOpen = open.cut;
    const oldMerged = merged.cut && !(Date.parse(merged.since) < Date.parse(started));
    if (!oldOpen && !oldMerged) return found;
    const branches = [...new Set([task.run_branch, ...repo.subBranches].filter((b): b is string => Boolean(b) && SAFE_BRANCH.test(b!) && !repo.trunks.has(b!)))];
    const forge = this.options.forge;
    const at = `${repo.root}\n${repo.remote}`;
    const asked: [string, "open" | "merged", Promise<ForgePr[] | undefined>][] = branches.map((branch) => [
      `the PR/MRs of ${repo.path} branch ${branch}`,
      "open",
      this.ask(`${at}\nbranch\n${branch}`, notBefore, () => forge.byBranch(repo.root, repo.remote, branch)),
    ]);
    if (oldOpen) asked.push([`the search of ${repo.path}'s open PR/MRs`, "open", this.ask(`${at}\nopen\n${task.id}`, notBefore, () => forge.open(repo.root, repo.remote, { search: task.id, max: LIST_MAX }))]);
    if (oldMerged) asked.push([`the search of ${repo.path}'s merged PR/MRs`, "merged", this.ask(`${at}\nmerged\n${task.id}`, notBefore, () => forge.merged(repo.root, repo.remote, { search: task.id, max: LIST_MAX }))]);
    for (const [what, state, answer] of asked) {
      const prs = await answer;
      if (prs) found.push(...prs);
      else missed(`${what} could not be read`, state);
    }
    return found;
  }

  private async detailsOf(repo: Repo, url: string, notBefore: number): Promise<PrDetails> {
    const known = this.details.get(url);
    // A merged one stays merged; an open one is asked again for a reading that must be new.
    if (known && this.time() - known.at < (known.read.state === "merged" ? MERGED_MS : OPEN_MS) && (known.read.state === "merged" || known.at >= notBefore)) return known.read;
    const forge = this.options.forge;
    const read = await this.call(() => prDetails(repo.root, repo.remote, url, (command, args, cwd, timeoutMs) => forge.exec(command as "gh" | "glab", args, cwd, timeoutMs)));
    this.details.set(url, { at: this.time(), read });
    return read;
  }

  private async gather(space: SpaceEntry, task: Task, notBefore: number): Promise<CardPrReading | undefined> {
    const key = this.key(space, task);
    const at = new Date(this.time()).toISOString();
    const gaps: Gaps = { unread: [], blind: [], notes: [] };
    const run = this.run(task);
    const seen = this.options.seen(task.id);
    const reported = [task.run_pr, run?.reportedPr, seen?.run_id === task.run_id ? seen?.url : undefined].filter((url): url is string => Boolean(url)).map(prPage);
    // A link may open a tab of the PR/MR's page: it names the PR/MR all the same, once.
    const links = [...new Set(task.links.map((link) => prPage(link.trim())).filter((link) => PR_LIKE.test(link)))];
    if (links.length > LINKS_READ) gaps.blind.push(`only ${LINKS_READ} of its ${links.length} PR/MR links are read`);
    const named = [...new Set([...reported, ...links.slice(0, LINKS_READ)])];
    // What was the card's the last time stays asked about: a PR/MR closed since falls off the open
    // list, and runs.json keeps it over a restart.
    const previous = this.latest(space, task)?.prs ?? run?.cardPrs ?? [];
    const repos = await this.repos(space, task, await this.checkouts(run, gaps), [...named, ...previous.map((pr) => pr.url)], gaps);
    const index = tieIndex(space.sync.plan);
    for (const url of named) {
      if (repos.some((repo) => urlIn(url, repo))) continue;
      // A link is the card's by a person's word; a report alone is only the agent's.
      if (links.includes(url)) gaps.blind.push(`the link ${url} is a PR/MR of a repository that is not read here`);
      else gaps.notes.push(`${url}, which its run reported, is in a repository that is not read here`);
    }

    interface Found {
      repo: Repo;
      url: string;
      listed?: ForgePr;
      ways: Way[];
      previous?: CardPr;
    }
    const found = new Map<string, Found>();
    const involved = (repo: Repo) => repo.home || repo.subBranches.size > 0 || named.some((url) => urlIn(url, repo)) || previous.some((pr) => pr.repo === repo.path);
    const perRepo = await Promise.all(repos.map(async (repo) => ({ repo, prs: await this.candidates(repo, task, involved(repo), notBefore, gaps) })));
    for (const { repo, prs } of perRepo) {
      for (const pr of prs) {
        const ways = cardTies({ task, index, repo, reported, pr });
        // A merged listing is newer than an open one of the same PR/MR.
        if (ways.length && (!found.has(pr.url) || pr.state === "merged")) found.set(pr.url, { repo, url: pr.url, listed: pr, ways });
      }
      // Named by the run or the card but in no list: closed, or older than the lists.
      for (const url of named) {
        if (!urlIn(url, repo) || [...found.keys()].some((known) => prKey(known) === prKey(url))) continue;
        found.set(url, { repo, url, ways: [reported.includes(url) ? "run" : "link"] });
      }
      for (const pr of previous) {
        if (pr.repo !== repo.path || found.has(pr.url)) continue;
        found.set(pr.url, { repo, url: pr.url, ways: pr.ways, previous: pr });
      }
    }
    // A PR/MR read before whose repository is not looked at now (unmapped meanwhile) stays as it was.
    const kept = previous.filter((pr) => !repos.some((repo) => repo.path === pr.repo));
    for (const pr of kept) if (isOpenPr(pr)) gaps.blind.push(`${pr.name} was open and its repository is not read now`);

    const strength = (f: Found) => (f.ways.includes("run") ? 0 : f.ways.includes("link") ? 1 : f.listed?.state === "open" || (f.previous && isOpenPr(f.previous)) ? 2 : 3);
    const ordered = [...found.values()].sort((a, b) => strength(a) - strength(b));
    if (ordered.length > PRS_MAX) gaps.blind.push(`only ${PRS_MAX} of its ${ordered.length} PR/MRs are read`);
    // The one PR/MR of the card's own project is read in full by the card's other reads already: its
    // list entry is enough here. A sub-agent's branch alone is looked for nowhere else.
    const [only] = ordered;
    const listOnly = ordered.length === 1 && Boolean(only!.repo.home && only!.listed && only!.ways.some((way) => way !== "sub_agent"));
    const prs: CardPr[] = [];
    const failed: Record<string, string> = {};
    await Promise.all(
      ordered.slice(0, PRS_MAX).map(async ({ repo, url, listed, ways, previous: last }) => {
        const label = listed?.label ?? last?.label ?? url.replace(/^.*\/(\d+)\/?$/, (_m, n: string) => `${forgeOf(repo.remote) === "github" ? "#" : "!"}${n}`);
        const named = (l: string) => ({ label: l, name: repo.home ? l : `${repo.path}${l}`, home: repo.home, repo: repo.path });
        const asListed = (pr: ForgePr): CardPr => ({
          url,
          ...named(label),
          state: pr.state === "open" && pr.draft ? "draft" : pr.state,
          title: pr.title ?? "",
          head: pr.head ?? "",
          headSha: pr.headSha ?? "",
          base: "",
          target: repo.target,
          mergeSha: pr.mergeSha ?? "",
          mergedAt: pr.mergedAt ?? "",
          createdAt: pr.createdAt ?? "",
          checks: null,
          review: "",
          merge: { state: "unknown", why: "" },
          ways,
        });
        if (listOnly) {
          prs.push(asListed(listed!));
          return;
        }
        try {
          const d = await this.detailsOf(repo, url, notBefore);
          // A fork's PR/MR is not the repository's own work.
          if (d.fork) return;
          const ties = listed ? ways : cardTies({ task, index, repo, reported, pr: { url: d.url, head: d.head, title: d.title, state: d.state === "draft" ? "open" : d.state, createdAt: d.created_at, mergedAt: d.merged_at } });
          if (!ties.length) return;
          prs.push({
            url: d.url,
            ...named(d.label),
            // The list is newer than a page read a moment ago.
            state: listed?.state === "merged" ? "merged" : d.state,
            title: d.title,
            head: d.head,
            headSha: d.head_sha,
            base: d.base,
            target: repo.target,
            mergeSha: d.merge_sha || (listed?.mergeSha ?? ""),
            mergedAt: d.merged_at || (listed?.mergedAt ?? ""),
            createdAt: d.created_at,
            checks: d.checks ? { state: d.checks.state === "passing" && !d.verified ? "none" : d.checks.state, passed: d.checks.passed, failing: d.checks.failing } : null,
            review: d.review,
            merge: d.merge,
            ways: ties,
          });
        } catch (error) {
          const why = String((error as Error)?.message ?? error);
          // An open one stays open whatever its page says; anything else is not known.
          if (listed?.state === "open") prs.push(asListed(listed));
          else if (last) prs.push(last);
          if (listed?.state !== "open") gaps.unread.push((failed[prKey(url)] = `${repo.path}${label} could not be read: ${cut(why, 120)}`));
        }
      }),
    );
    const cached = kept.filter((pr) => !prs.some((read) => read.url === pr.url));
    prs.push(...cached);
    const all = inOrder(prs);
    if (run) {
      const remembered = all.filter((pr) => pr.state !== "closed");
      if (JSON.stringify(remembered) !== JSON.stringify(run.cardPrs ?? [])) {
        run.cardPrs = remembered;
        this.options.runs()?.save();
      }
    }
    return { run: task.run_id ?? "", key, at, prs: all, unread: gaps.unread.sort(), blind: gaps.blind.sort(), notes: gaps.notes.sort(), ...(cached.length ? { cached: cached.map((pr) => pr.url).sort() } : {}), ...(Object.keys(failed).length ? { failed } : {}) };
  }
}
