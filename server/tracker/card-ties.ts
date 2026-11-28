import type { Task } from "../../shared/model.ts";
import type { TieIndex, Way } from "../reconcile/ties.ts";
import { normalizeRemote } from "../spaces/mapping.ts";
import { type ForgePr, prKey, prUrlOfProject } from "./forge.ts";
import { idMatches, namedIds } from "./merged.ts";

/**
 * Whether a PR/MR found in any repository is the card's work (03-model.md, PR/MRs across
 * repositories); pure. The ties: the card's run reported it; the card links it; the exact id in its
 * title or source branch; its source branch is the run's own, in whatever repository; or the branch of
 * a checkout a sub-agent of the run worked in. A description never ties one. A branch alone is a weak
 * tie, since other work may use the same name: it counts only when nothing gives the PR/MR to another
 * card.
 */

export interface TieRepo {
  remote: string;
  webHost?: string;
  /** The space's project key; "" for a repository that is none of the space's. */
  project: string;
  /** Branches work is merged into there: no PR/MR from one of them is a run's. */
  trunks: ReadonlySet<string>;
  /** Branches of the run's sub-agent checkouts in this repository. */
  subBranches: ReadonlySet<string>;
}

export interface TieInput {
  task: Task;
  index: TieIndex;
  repo: TieRepo;
  /** PR/MR URLs the card's run reported or recorded. */
  reported: readonly string[];
  pr: Pick<ForgePr, "url" | "head" | "title" | "state" | "createdAt" | "mergedAt">;
}

export const PR_LIKE = /\/(?:pull|merge_requests)\/\d+/;

/** A PR/MR's own page: a tab, a note or a query of it (`/files`, `#note_1`) left out. */
export const prPage = (url: string): string => url.replace(/^(https:\/\/\S+?\/(?:-\/merge_requests|pull)\/\d+)(?:[/?#]\S*)?$/, "$1");

/**
 * Whether a PR/MR URL is one of this repository. One outside the space names no web host, so there the
 * path alone is compared (a forge may serve its pages on another host than the remote's).
 */
export function urlIn(url: string, repo: Pick<TieRepo, "remote" | "webHost" | "project">): boolean {
  if (prUrlOfProject(prPage(url), repo.remote, repo.webHost)) return true;
  if (repo.project || !PR_LIKE.test(url)) return false;
  const normal = normalizeRemote(repo.remote);
  return prKey(url).split("#")[0] === normal.slice(normal.indexOf("/") + 1).toLowerCase();
}

/** The ways this PR/MR is tied to the card, strongest first; empty when it is not its work. */
export function cardTies({ task, index, repo, reported, pr }: TieInput): Way[] {
  const key = prKey(pr.url);
  const here = (url: string) => urlIn(url, repo) && prKey(url) === key;
  const run = reported.some(here);
  const others = (ids: string[] | undefined) => (ids ?? []).filter((id) => id !== task.id);
  // Another card's run reported it: its work, whatever else names this card.
  if (!run && others(index.claims.get(key)).length) return [];
  const link = task.links.some((url) => here(url.trim()));
  const ways: Way[] = [...(run ? (["run"] as const) : []), ...(link ? (["link"] as const) : [])];
  const created = Date.parse(task.created ?? "");
  const before = (at: string | undefined) => !(Date.parse(at ?? "") > created);
  // Merged or closed before the card existed: earlier work, which only the run's own report outweighs.
  if (!run && ((pr.state === "merged" && before(pr.mergedAt)) || (pr.state === "closed" && !link && before(pr.createdAt)))) return [];
  const head = pr.head ?? "";
  // From a trunk it only carries work onwards (a release, a promotion).
  if (repo.trunks.has(head)) return ways;
  const named = idMatches({ title: pr.title, head }, task.id);
  const known = (text: string) => others(namedIds(text)).some((id) => index.tasks.has(id));
  // The run's own branch is its evidence whatever id its name carries.
  const branchNames = head !== task.run_branch && known(head);
  const another = branchNames || known(pr.title ?? "");
  const planned = repo.project ? others(index.branches.get(`${repo.project}\n${head}`)).length > 0 : false;
  // A branch that is another card's, by its name or its plan, is that card's even where a title names this one.
  const theirs = planned || branchNames;
  if (theirs && !named.includes("id_in_branch")) return ways;
  ways.push(...named);
  // The branch alone does not outweigh a title that names another card.
  if (!named.length && (another || !head)) return ways;
  if (head && head === task.run_branch) ways.push("branch");
  // A sub-agent may open an older checkout (a review of someone's branch): only what was opened since counts.
  if (head && repo.subBranches.has(head) && !before(pr.createdAt)) ways.push("sub_agent");
  return ways;
}
