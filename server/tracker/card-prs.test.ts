import { test } from "node:test";
import assert from "node:assert/strict";
import { writeGoneSettings } from "../gone.ts";
import { join } from "node:path";
import { reconcile } from "../api/reconcile.ts";
import { getTask, getTaskWithRuns, readBoard } from "../api/reads.ts";
import { projectCheckout } from "../api/testing.ts";
import { startTask } from "../api/writes.ts";
import { taskDelivery } from "../delivery.ts";
import { readOverview } from "../overview.ts";
import { type FakePr, PR_URL, reconcileSetup } from "../reconcile/testing.ts";
import { writeRule } from "../reconcile/rules.ts";
import { tieIndex } from "../reconcile/ties.ts";
import { acceptanceBrief } from "../../shared/acceptance.ts";
import { tasksResultRpc } from "../../shared/api.ts";
import { acceptCheck, taskChecks, taskResult } from "../result.ts";
import { RunStore } from "../runner/runs.ts";
import { type FakeAgent, settled } from "../runner/testing.ts";
import { sh } from "../sync/testing.ts";
import { taskView } from "../views.ts";
import { PARENT_AGENT_LABEL } from "../wait.ts";
import { systemGit } from "../sync/git.ts";
import { CardPrTracker } from "./card-prs.ts";
import { cardTies, type TieRepo } from "./card-ties.ts";
import { ForgeCli, prKey } from "./forge.ts";

/**
 * A card's PR/MRs across repositories (JOBBY-DRZJQ): the run did part of its work in other projects of
 * the space and, through sub-agents, in a repository the space does not list. Made-up numbers; the
 * repositories are `acme/core` (the card's), `acme/site` (the space's) and `acme/gateway` (outside it).
 */

const PROFILE = { id: "p1", name: "Review", provider: "claude", model: "claude-haiku-5-5", modeId: "default" };
const HOST = "ergo-mbp";
const ID = "TST-AC001";
const SITE = "acme/site";
const GATEWAY = "acme/gateway";
const minutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();

/** A TST space whose core and site projects are mapped here, and a Paseo project outside the space. */
async function world(mode: "report" | "close" | "off" = "off") {
  const s = await reconcileSetup(mode, { paseo: { profiles: [PROFILE] } });
  s.ctx.now = () => new Date();
  const roots = { core: s.dashboard.projectRoots.get("prj_core")!, site: projectCheckout(), gateway: projectCheckout() };
  // As a clone of a real repository has it: the default branch is the one work is merged into.
  for (const root of Object.values(roots)) sh(root, "remote", "set-head", "origin", "main");
  s.github.roots = { [roots.core]: "acme/core", [roots.site]: SITE, [roots.gateway]: GATEWAY };
  s.dashboard.updateMapping([
    { projectId: "prj_core", name: "core", remote: "https://github.com/acme/core", rootPath: roots.core },
    { projectId: "prj_site", name: "site", remote: "git@github.com:acme/site.git", rootPath: roots.site },
    { projectId: "prj_gateway", name: "gateway", remote: "git@github.com:acme/gateway.git", rootPath: roots.gateway },
  ]);
  return { ...s, roots };
}
type World = Awaited<ReturnType<typeof world>>;

/** A card of core with a live run on this Mac. */
async function running(s: World, acceptance = ["[x] Code works"]) {
  await s.card(ID, "status: todo\n", { acceptance });
  const answer = await startTask(s.ctx, { task: ID, profile: "Review" });
  assert.equal(answer.ok, true, answer.error);
  const run = s.dashboard.runs!.byTask(ID)!;
  await settled(() => run.activity !== "launching");
  await s.settle();
  return run;
}

/** A sub-agent of the run's agent, in a worktree of its own of a Paseo project. */
function subAgent(s: World, parent: string, id: string, projectId: keyof World["roots"], branch: string, extra: Partial<FakeAgent> = {}) {
  s.fake.agents.set(id, {
    id,
    workspaceId: `wks_${id}`,
    request: {},
    labels: { [PARENT_AGENT_LABEL]: parent },
    timeline: [],
    history: [],
    status: "closed",
    pendingPermissions: [],
    lastError: null,
    archivedAt: null,
    project: { projectKey: `prj_${projectId}`, checkout: { isGit: true, currentBranch: branch, worktreeRoot: `/tmp/worktrees/${id}`, mainRepoRoot: s.roots[projectId], isPaseoOwnedWorktree: true } },
    ...extra,
  });
}

const pr = (n: number, extra: Partial<FakePr>): FakePr => ({ n, checks: ["SUCCESS"], createdAt: minutes(1), mergedAt: minutes(5), ...extra });
const stop = (s: World, run: Awaited<ReturnType<typeof running>>) => s.dashboard.runs!.setActivity(run, "stopped", new Date().toISOString());
const needOf = (s: World) => readOverview(s.dashboard, {}, HOST).needs_you.find((n) => n.task === ID);

/** Four PR/MRs of one run: its own draft, one merged through a sub-agent's branch, two more drafts. */
function four(s: World, run: Awaited<ReturnType<typeof running>>) {
  subAgent(s, run.agentId!, "sub-gateway", "gateway", "side/parser", { archivedAt: minutes(0) });
  s.github.prs = [
    pr(71, { head: run.branch, draft: true }),
    // In a repository outside the space, tied by the sub-agent's branch alone.
    pr(6, { repo: GATEWAY, head: "side/parser", state: "MERGED", title: "parser cache" }),
    // In a project of the space: one on the run's branch, one naming the card in its title.
    pr(16, { repo: SITE, head: run.branch, draft: true }),
    pr(18, { repo: SITE, head: "chore/docs", draft: true, title: `Document the parser (${ID})`, checks: ["FAILURE"] }),
    // Named in a description only: no work of this card.
    pr(19, { repo: SITE, head: "chore/other", title: "Something else", body: `Not here: ${ID}` }),
  ];
}

test("a sub-agent's PR in another repository is the card's, also after Paseo forgot the sub-agent", async () => {
  const s = await world();
  try {
    const run = await running(s);
    subAgent(s, run.agentId!, "sub-gateway", "gateway", "side/parser", { archivedAt: minutes(0) });
    // A sub-agent's own sub-agent, and one in a main checkout, whose branch is whatever its owner left.
    subAgent(s, "sub-gateway", "sub-deeper", "site", "side/deeper");
    subAgent(s, run.agentId!, "sub-main", "site", "someone/else", { project: { projectKey: "prj_site", checkout: { isGit: true, currentBranch: "someone/else", worktreeRoot: s.roots.site, mainRepoRoot: s.roots.site, isPaseoOwnedWorktree: false } } });
    s.github.prs = [
      pr(6, { repo: GATEWAY, head: "side/parser", title: "parser cache" }),
      pr(7, { repo: SITE, head: "side/deeper", title: "deeper work" }),
      pr(8, { repo: SITE, head: "someone/else", title: "not this run's" }),
    ];
    const first = await s.dashboard.cards.within(s.space(), s.taskOf(ID), 20_000);
    assert.deepEqual(first!.prs.map((p) => [p.name, p.ways]).sort(), [["acme/gateway#6", ["sub_agent"]], ["acme/site#7", ["sub_agent"]]]);
    assert.deepEqual(first!.unread, []);

    for (const id of ["sub-gateway", "sub-deeper", "sub-main"]) s.fake.agents.delete(id);
    const again = await s.dashboard.cards.readAnew(s.space(), s.taskOf(ID));
    assert.deepEqual(again!.prs.map((p) => p.name).sort(), ["acme/gateway#6", "acme/site#7"], "the checkouts are kept in runs.json");
    assert.equal(s.dashboard.runs!.byTask(ID)!.subCheckouts?.length, 2);
  } finally {
    s.stop();
  }
});

test("a partly merged card whose agent is gone: every read counts all its PR/MRs and none says nothing is merged", async () => {
  const s = await world();
  writeGoneSettings(s.dashboard, { mode: "shadow" });
  try {
    const run = await running(s);
    four(s, run);
    stop(s, run);
    await s.settle();
    // The background passes: the card's PR/MRs, then the reading of a hold whose agent is gone.
    await s.dashboard.cards.pass();
    await s.pass();
    await s.settle();

    const task = await getTaskWithRuns(s.ctx, { task: ID });
    assert.equal(task.error, "");
    assert.deepEqual([task.prs?.summary, task.prs?.merged, task.prs?.total], ["1 of 4 merged", 1, 4]);
    assert.deepEqual(
      task.prs!.list.map((p) => [p.pr, p.state, p.checks]),
      [
        ["#71", "draft", "passing"],
        ["acme/site#16", "draft", "passing"],
        ["acme/site#18", "draft", "failing"],
        ["acme/gateway#6", "merged", "passing"],
      ],
    );
    assert.equal(task.needs, "partial");
    assert.match(task.next, /^partial merge: 1 of 4 PR\/MRs merged, still open: /);
    assert.doesNotMatch(`${task.next} ${task.state}`, /no merge of its own/);

    const need = needOf(s);
    assert.equal(need?.kind, "partial");
    assert.match(need!.why, /^partial merge: 1 of 4 PR\/MRs merged; /);
    assert.deepEqual(need!.cards![0]!.links.map((l) => l.url).sort(), [PR_URL(16, SITE), PR_URL(18, SITE), PR_URL(71), PR_URL(6, GATEWAY)].sort());
    assert.equal((await readBoard(s.ctx, {})).columns.flatMap((c) => c.tasks).find((t) => t.id === ID)!.needs, "partial");

    const checks = await taskChecks(s.ctx, { task: ID }, s.github.runner());
    assert.deepEqual([checks.pr, checks.state, checks.prs?.summary], ["#71", "draft", "1 of 4 merged"]);

    const delivery = await taskDelivery(s.ctx, { task: ID });
    assert.equal(delivery.stage, "waiting_for_merge");
    assert.match(delivery.next, /^partial merge: 1 of 4 PR\/MRs merged, still open: /);
    const step = delivery.steps.find((st) => st.step === "MR")!;
    assert.equal(step.state, "partly merged");
    assert.match(step.fact, /^1 of 4 merged: #71 draft, checks passing; acme\/site#16 draft.*acme\/gateway#6 merged \(/);

    const rec = await reconcile(s.ctx, { task: ID });
    assert.deepEqual(rec.tasks.map((row) => [row.merged.map((p) => p.pr), row.open?.map((p) => p.pr).sort()]), [[["acme/gateway#6"], ["#71", "acme/site#16", "acme/site#18"]]]);

    assert.equal(taskView(s.dashboard, { task: ID }).prs?.summary, "1 of 4 merged");
    assert.deepEqual([s.taskOf(ID).status, s.taskOf(ID).run_id], ["in_progress", run.run_id], "nothing moved");
  } finally {
    s.stop();
  }
});

test("another repository's merged PR with the card's id beside the own draft: delivery names both", async () => {
  const s = await world();
  writeGoneSettings(s.dashboard, { mode: "shadow" });
  try {
    const run = await running(s);
    await s.sync().record([{ op_id: "op-review", kind: "transition", id: ID, to: "review", run_id: run.run_id, run_pr: PR_URL(33), at: new Date().toISOString() }]).outcomes;
    s.github.prs = [pr(33, { head: run.branch, draft: true }), pr(88, { repo: SITE, head: "task/endpoint", state: "MERGED", title: `${ID}: route the new endpoint` })];
    stop(s, run);
    await s.settle();
    const delivery = await taskDelivery(s.ctx, { task: ID });
    assert.match(delivery.next, /^partial merge: 1 of 2 PR\/MRs merged, still open: #33; /);
    assert.match(delivery.steps.find((st) => st.step === "MR")!.fact, /1 of 2 merged: #33 draft.*acme\/site#88 merged/);
    assert.match(delivery.qa_handoff, new RegExp(PR_URL(88, SITE)));
  } finally {
    s.stop();
  }
});

for (const mode of ["off", "close"] as const) {
  test(`a run's merged PR does not end it while another PR of the card is open (rule ${mode})`, async () => {
    const s = await world(mode);
    try {
      const run = await running(s);
      s.github.tips[run.branch] = "a".repeat(40);
      const own = pr(41, { head: run.branch, state: "MERGED", headSha: "a".repeat(40), mergedAt: minutes(60) });
      const other = pr(16, { repo: SITE, head: run.branch, createdAt: minutes(1) });
      s.github.prs = [own, other];
      s.dashboard.runs!.setActivity(run, "waiting", new Date().toISOString());

      await s.dashboard.prs.checkAll();
      await s.settle();
      const held = s.taskOf(ID);
      assert.deepEqual([held.status, held.run_ended, held.auto_closed], ["in_progress", undefined, undefined]);
      assert.match(getTask(s.ctx, { task: ID }).pr, /not closed: partial merge: 1 of 2 PR\/MRs merged \(#41\); still open: acme\/site#16/);
      const need = needOf(s);
      assert.equal(need?.kind, "partial");
      assert.deepEqual(need!.cards![0]!.links.map((l) => l.url), [PR_URL(16, SITE), PR_URL(41)]);
      assert.match(need!.next, /finish and merge acme\/site#16/);

      // The other one merges: once the card's PR/MRs are read again, the run's own merge ends it.
      s.github.prs = [own, { ...other, state: "MERGED", mergedAt: minutes(61) }];
      await s.dashboard.prs.checkAll();
      await s.settle();
      assert.equal(s.taskOf(ID).status, "in_progress", "a recent reading that holds it is not asked for again");
      await s.dashboard.cards.readAnew(s.space(), s.taskOf(ID));
      await s.dashboard.prs.checkAll();
      await s.settle();
      assert.equal(s.taskOf(ID).status, "done", getTask(s.ctx, { task: ID }).pr);
    } finally {
      s.stop();
    }
  });
}

/** A run on this Mac with its own PR #41 merged and every acceptance line ticked: only the rest can hold it. */
async function merged41(s: World) {
  const run = await running(s);
  s.github.tips[run.branch] = "a".repeat(40);
  const own = pr(41, { head: run.branch, state: "MERGED", headSha: "a".repeat(40), mergedAt: minutes(60) });
  s.github.prs = [own];
  return { run, own };
}

/** The next pass over the run's PR/MR, with the card's repositories asked again. */
async function nextPass(s: World) {
  await s.dashboard.cards.readAnew(s.space(), s.taskOf(ID));
  await s.dashboard.prs.checkAll();
  await s.settle();
}

test("a repository that answered before and stops answering holds the closing, and says which", async () => {
  const s = await world();
  try {
    await merged41(s);
    await s.dashboard.cards.readAnew(s.space(), s.taskOf(ID));
    s.github.silent = [SITE];
    await nextPass(s);
    assert.equal(s.taskOf(ID).status, "in_progress");
    assert.match(getTask(s.ctx, { task: ID }).pr, /not closed: not every PR\/MR of it could be read: the .* PR\/MRs of acme\/site could not be listed/);
    assert.equal(needOf(s)?.kind, "merged", "Needs you says why it stays");
    assert.match(needOf(s)!.why, /not closed: not every PR\/MR/);
    s.github.silent = [];
    await nextPass(s);
    assert.equal(s.taskOf(ID).status, "done");
  } finally {
    s.stop();
  }
});

test("a repository that never answered here and shows no work of the card holds nothing, and is noted", async () => {
  const s = await world();
  try {
    await merged41(s);
    s.github.silent = [SITE];
    const reading = await s.dashboard.cards.readAnew(s.space(), s.taskOf(ID));
    assert.deepEqual([reading!.unread, reading!.blind], [[], []]);
    assert.match(reading!.notes.join(), /acme\/site could not be listed/);
    await nextPass(s);
    assert.equal(s.taskOf(ID).status, "done");
  } finally {
    s.stop();
  }
});

test("a repository that ever answered still holds after a restart", async () => {
  const s = await world();
  try {
    await merged41(s);
    await s.dashboard.cards.readAnew(s.space(), s.taskOf(ID));
    // As a restart finds it: another tracker, with only the file to remember by.
    const again = new CardPrTracker({
      spaces: () => [s.space()],
      projectRoot: (id) => s.dashboard.projectRoots.get(id),
      localProjects: () => [],
      runs: () => s.dashboard.runs,
      paseo: () => s.fake.api(),
      forge: new ForgeCli(s.github.runner()),
      git: systemGit,
      seen: () => undefined,
      answeredIn: join(s.dashboard.dataDir, "card-repos.json"),
    });
    s.github.silent = [SITE];
    const reading = await again.read(s.space(), s.taskOf(ID));
    assert.match(reading!.unread.join(), /acme\/site could not be listed/);
  } finally {
    s.stop();
  }
});

test("a repository a sub-agent worked in holds the closing while it does not answer, even from the first read", async () => {
  const s = await world();
  try {
    const { run } = await merged41(s);
    subAgent(s, run.agentId!, "sub-gateway", "gateway", "side/parser");
    s.github.silent = [GATEWAY];
    await nextPass(s);
    assert.equal(s.taskOf(ID).status, "in_progress");
  } finally {
    s.stop();
  }
});

test("an open PR stays the card's while its repository cannot be read any more, reading after reading and after a restart", async () => {
  const s = await world();
  try {
    const { run, own } = await merged41(s);
    s.github.prs = [own, pr(16, { repo: SITE, head: run.branch })];
    await nextPass(s);
    assert.equal(s.taskOf(ID).status, "in_progress");
    // The project leaves Paseo on this Mac.
    s.dashboard.updateMapping([{ projectId: "prj_core", name: "core", remote: "https://github.com/acme/core", rootPath: s.roots.core }]);
    for (let reading = 1; reading <= 3; reading += 1) {
      await nextPass(s);
      assert.equal(s.taskOf(ID).status, "in_progress", `reading ${reading}`);
      assert.deepEqual(s.dashboard.cardPrsOf(s.taskOf(ID))!.prs.map((p) => [p.name, p.state]), [["acme/site#16", "open"], ["#41", "merged"]]);
    }
    // As after a restart: nothing in memory, only runs.json.
    assert.deepEqual(new RunStore(join(s.dashboard.dataDir, "runs.json")).runs.get(run.run_id)!.cardPrs?.map((p) => p.name), ["acme/site#16", "#41"]);
  } finally {
    s.stop();
  }
});

test("a run this Mac has no record of is not ended by its merge here: its sub-agents' repositories are unknown", async () => {
  const s = await world();
  try {
    const { run } = await merged41(s);
    s.dashboard.runs!.remove(run.run_id);
    await nextPass(s);
    assert.equal(s.taskOf(ID).status, "in_progress");
    assert.match(getTask(s.ctx, { task: ID }).pr, /not closed: this Mac has no record of its run \(on ergo-mbp\)/);
  } finally {
    s.stop();
  }
});

test("a sub-agent's PR merged into the run's branch is carried by the run's own merge", async () => {
  const s = await world();
  try {
    const { run, own } = await merged41(s);
    subAgent(s, run.agentId!, "sub-side", "site", "side/part");
    const part = pr(40, { repo: SITE, head: "side/part", base: run.branch, state: "MERGED", mergedAt: minutes(30) });
    const open = pr(42, { repo: SITE, head: run.branch, state: "OPEN" });
    s.github.prs = [own, part, open];
    await nextPass(s);
    assert.equal(s.taskOf(ID).status, "in_progress", "the branch it went into is not merged yet");
    s.github.prs = [own, part, { ...open, state: "MERGED", mergedAt: minutes(40) }];
    await nextPass(s);
    assert.equal(s.taskOf(ID).status, "done", getTask(s.ctx, { task: ID }).pr);
  } finally {
    s.stop();
  }
});

test("a PR of another repository merged past its target branch holds the run", async () => {
  const s = await world();
  try {
    const { own } = await merged41(s);
    s.github.prs = [own, pr(40, { repo: SITE, head: "side/part", base: "release/next", title: `Part (${ID})`, state: "MERGED", mergedAt: minutes(30) })];
    await nextPass(s);
    assert.equal(s.taskOf(ID).status, "in_progress");
    assert.match(getTask(s.ctx, { task: ID }).pr, /not closed: acme\/site#40 was merged into release\/next, not main/);
  } finally {
    s.stop();
  }
});

test("more sub-agent checkouts than are looked at is said, and holds the closing", async () => {
  const s = await world();
  try {
    const { run } = await merged41(s);
    for (let i = 0; i < 51; i += 1) subAgent(s, run.agentId!, `sub-${i}`, "site", `side/part-${i}`);
    await nextPass(s);
    assert.equal(s.taskOf(ID).status, "in_progress");
    assert.match(getTask(s.ctx, { task: ID }).pr, /only 50 of the 51 checkouts/);
    // Paseo forgot the agents: what was past the limit is still said.
    for (let i = 0; i < 51; i += 1) s.fake.agents.delete(`sub-${i}`);
    await nextPass(s);
    assert.equal(s.taskOf(ID).status, "in_progress");
    assert.match(getTask(s.ctx, { task: ID }).pr, /only 50 of the 51 checkouts/);
  } finally {
    s.stop();
  }
});

test("a link to a PR outside the space is read in its Paseo project; one that cannot be read holds the closing", async () => {
  const s = await world();
  try {
    const { own } = await merged41(s);
    const linked = pr(7, { repo: GATEWAY, head: "chore/linked" });
    s.github.prs = [own, linked];
    const link = (url: string) => s.sync().record([{ op_id: `op-link-${url.length}`, kind: "set", id: ID, field: "links", value: [url], expect: s.taskOf(ID).links }]).outcomes;
    await link(PR_URL(7, GATEWAY));
    await nextPass(s);
    assert.deepEqual(s.dashboard.cardPrsOf(s.taskOf(ID))!.prs.map((p) => [p.name, p.ways.includes("link")]), [["acme/gateway#7", true], ["#41", false]]);
    assert.equal(s.taskOf(ID).status, "in_progress");
    await link("https://github.com/elsewhere/tool/pull/1234");
    await nextPass(s);
    assert.match(getTask(s.ctx, { task: ID }).pr, /is a PR\/MR of a repository that is not read here/);
  } finally {
    s.stop();
  }
});

test("a link to a tab of the own PR's page is that PR, and holds nothing", async () => {
  const s = await world();
  try {
    await merged41(s);
    await s.sync().record([{ op_id: "op-tab", kind: "set", id: ID, field: "links", value: [`${PR_URL(41)}/files`], expect: s.taskOf(ID).links }]).outcomes;
    await nextPass(s);
    assert.deepEqual(s.dashboard.cardPrsOf(s.taskOf(ID))!.blind, []);
    assert.equal(s.taskOf(ID).status, "done", getTask(s.ctx, { task: ID }).pr);
  } finally {
    s.stop();
  }
});

test("a sub-agent's repository behind an SSH alias is said, and holds the closing", async () => {
  const s = await world();
  try {
    const { run } = await merged41(s);
    s.dashboard.updateMapping([
      { projectId: "prj_core", name: "core", remote: "https://github.com/acme/core", rootPath: s.roots.core },
      { projectId: "prj_gateway", name: "gateway", remote: "github-work:acme/gateway.git", rootPath: s.roots.gateway },
    ]);
    subAgent(s, run.agentId!, "sub-alias", "gateway", "side/parser");
    await nextPass(s);
    assert.equal(s.taskOf(ID).status, "in_progress");
    assert.match(getTask(s.ctx, { task: ID }).pr, /has a remote that names no forge here/);
  } finally {
    s.stop();
  }
});

test("a merged PR that only mentions the card makes no partial merge", async () => {
  const s = await world();
  try {
    const run = await running(s);
    s.github.prs = [pr(41, { head: run.branch, draft: true }), pr(42, { head: "chore/other", state: "MERGED", title: "Other work", body: `Follow-up to ${ID}` })];
    stop(s, run);
    await s.settle();
    await s.dashboard.cards.pass();
    await s.pass();
    await s.settle();
    assert.notEqual(needOf(s)?.kind, "partial", needOf(s)?.why);
    assert.doesNotMatch(needOf(s)!.why, /partial merge/);
  } finally {
    s.stop();
  }
});

test("switching the closing rule off leaves no old partial merge in Needs you", async () => {
  const s = await world("close");
  try {
    s.github.prs = [pr(41, { state: "MERGED", mergedAt: minutes(60) }), pr(16, { repo: SITE, head: "chore/rest", title: `Rest of ${ID}` })];
    await s.card(ID, `status: todo\nlinks: ["${PR_URL(41)}"]\n`, { acceptance: ["[x] Code works"] });
    await s.pass();
    assert.equal(needOf(s)?.kind, "partial");
    writeRule(s.dashboard.dataDir, { space: "TST", project: "core", mode: "off", no_checks_ok: false });
    assert.equal(needOf(s), undefined);
  } finally {
    s.stop();
  }
});

test("a card no run holds is not closed by rule while a PR naming it is open elsewhere, and Needs you says partial merge", async () => {
  const s = await world("close");
  try {
    const own = pr(41, { state: "MERGED", mergedAt: minutes(60) });
    const other = pr(16, { repo: SITE, head: "chore/rest", title: `Rest of ${ID}` });
    s.github.prs = [own, other];
    await s.card(ID, `status: todo\nlinks: ["${PR_URL(41)}"]\n`, { acceptance: ["[x] Code works"] });
    await s.pass();
    await s.settle();
    assert.deepEqual([s.taskOf(ID).status, s.taskOf(ID).auto_closed], ["todo", undefined]);
    const verdict = s.dashboard.reconciler.verdict(s.space(), s.taskOf(ID))!;
    assert.equal(verdict.holds[0]!.code, "partial");
    const needs = readOverview(s.dashboard, {}, HOST).needs_you.filter((n) => n.task === ID);
    assert.deepEqual(needs.map((n) => n.kind), ["partial"], "said once");
    assert.match(needs[0]!.why, /partial merge: 1 of 2 PR\/MRs merged \(#41\); still open: acme\/site#16/);
    assert.ok(needs[0]!.cards![0]!.links.some((l) => l.url === PR_URL(16, SITE)));
    assert.deepEqual((await reconcile(s.ctx, { task: ID })).tasks.map((row) => row.open?.map((p) => p.pr)), [["acme/site#16"]]);

    s.github.prs = [own, { ...other, state: "MERGED", mergedAt: minutes(61) }];
    // As the next background pass reads it once the last reading is old.
    await s.dashboard.cards.readAnew(s.space(), s.taskOf(ID));
    await s.pass();
    await s.settle();
    assert.equal(s.taskOf(ID).status, "done", JSON.stringify(s.dashboard.reconciler.verdict(s.space(), s.taskOf(ID))?.holds));
  } finally {
    s.stop();
  }
});

test("an agent that asks is heard first, with the partial merge and its links beside; one at work needs nobody", async () => {
  const s = await world();
  try {
    const run = await running(s);
    s.github.prs = [pr(41, { head: run.branch, draft: true }), pr(16, { repo: SITE, head: run.branch, state: "MERGED" })];
    await s.dashboard.cards.within(s.space(), s.taskOf(ID), 20_000);
    s.dashboard.runs!.setActivity(run, "working", new Date().toISOString());
    assert.equal(needOf(s), undefined);
    s.dashboard.runs!.setActivity(run, "waiting", new Date().toISOString());
    assert.equal(needOf(s)?.kind, "partial");
    run.waitingOn = { kind: "user", note: "which one first?", at: new Date().toISOString() };
    const asks = needOf(s)!;
    assert.equal(asks.kind, "answer");
    assert.match(asks.next, /partial merge: 1 of 2 PR\/MRs merged \(acme\/site#16\); still open: #41 \(draft\): release it to done only once/);
    assert.equal(asks.cards![0]!.links.length, 2);
    s.dashboard.runs!.setActivity(run, "needs_input", new Date().toISOString());
    assert.equal(needOf(s)?.kind, "permission");
  } finally {
    s.stop();
  }
});

test("accepting a partly merged card is said before it is confirmed", async () => {
  const s = await world();
  try {
    const run = await running(s);
    await s.sync().record([{ op_id: "op-review", kind: "transition", id: ID, to: "review", run_id: run.run_id, run_pr: PR_URL(41), at: new Date().toISOString() }]).outcomes;
    s.github.prs = [pr(41, { head: run.branch, state: "MERGED" }), pr(16, { repo: SITE, head: run.branch })];
    const check = await acceptCheck(s.ctx, { task: ID }, s.github.runner());
    assert.equal(check.error, "");
    assert.match(check.result, /; partial merge: 1 of 2 PR\/MRs merged \(#41\); still open: acme\/site#16$/);
  } finally {
    s.stop();
  }
});

test("which PR/MR of another repository is the card's", () => {
  const card = { type: "task", id: "TST-AC001", project: "core", status: "in_progress", run_branch: "feat/parser", created: "2026-11-20T10:00:00Z", links: [] as string[] };
  const other = { type: "task", id: "TST-AC002", project: "site", status: "in_progress", run_branch: "feat/shared", run_pr: PR_URL(9, SITE), created: "2026-11-20T10:00:00Z", links: [] as string[] };
  const index = tieIndex({ entities: new Map([card, other].map((entity) => [entity.id, { entity }])) } as never);
  const repo: TieRepo = { remote: "git@github.com:acme/site.git", project: "site", trunks: new Set(["main"]), subBranches: new Set(["side/parser", "feat/shared"]) };
  const ties = (extra: Partial<FakePr> & { url?: string }, task = card) =>
    cardTies({
      task: task as never,
      index,
      repo,
      reported: [],
      pr: { url: extra.url ?? PR_URL(1, SITE), head: extra.head ?? "chore/x", title: extra.title ?? "x", state: extra.state === "MERGED" ? "merged" : "open", createdAt: extra.createdAt ?? "2026-11-21T10:00:00Z", mergedAt: extra.mergedAt },
    });
  assert.deepEqual(ties({ head: "feat/parser" }), ["branch"]);
  assert.deepEqual(ties({ head: "side/parser" }), ["sub_agent"]);
  assert.deepEqual(ties({ title: "Fix (TST-AC001)" }), ["id_in_title"]);
  assert.deepEqual(ties({ head: "fix/tst-ac001-part" }), ["id_in_branch"]);
  assert.deepEqual(ties({}), [], "nothing names it");
  assert.deepEqual(ties({ url: PR_URL(9, SITE), title: "Fix (TST-AC001)" }), [], "another card's run reported it");
  assert.deepEqual(ties({ head: "feat/shared" }), [], "another card plans that branch in that repository");
  assert.deepEqual(ties({ head: "feat/parser", title: "TST-AC002: its own" }), [], "its title names another card");
  assert.deepEqual(ties({ head: "task/tst-ac002-next", title: "TST-AC002: follow-up of TST-AC001" }), [], "the branch is another card's");
  assert.deepEqual(ties({ head: "feat/shared", title: "After TST-AC001" }), [], "and so is a branch another card plans");
  assert.deepEqual(ties({ head: "chore/x", title: "TST-AC002, TST-AC001: both" }), ["id_in_title"]);
  const after = { ...card, run_branch: "fix/after-tst-ac002" };
  assert.deepEqual(ties({ head: after.run_branch, title: "TST-AC001: site part" }, after), ["id_in_title", "branch"], "the run's own branch, whatever its name carries");
  assert.deepEqual(ties({ head: after.run_branch }, after), ["branch"]);
  assert.deepEqual(ties({ head: "main", title: "release" }), []);
  assert.deepEqual(ties({ head: "feat/parser", state: "MERGED", mergedAt: "2026-11-19T10:00:00Z" }), [], "merged before the card existed");
  assert.deepEqual(ties({ head: "side/parser", createdAt: "2026-11-01T10:00:00Z" }), [], "a sub-agent on a branch opened before the card: a review, not its work");
});

test("a forge outage keeps the earlier entries in view as stale, never as current checks or review; a new read recovers", async () => {
  const s = await world();
  try {
    const { run, own } = await merged41(s);
    await s.sync().record([{ op_id: "op-review", kind: "transition", id: ID, to: "review", run_id: run.run_id, run_pr: PR_URL(41), at: new Date().toISOString() }]).outcomes;
    s.github.prs = [own, pr(16, { repo: SITE, head: own.head, state: "MERGED", mergedAt: minutes(61) })];
    const ask = async () => {
      await s.dashboard.cards.readAnew(s.space(), s.taskOf(ID));
      const result = await taskResult(s.ctx, { task: ID }, s.github.runner());
      const brief = acceptanceBrief({ pr: null, prs: result.prs, merged: [], acceptance: [{ text: "Code works", done: true }], result });
      return { result, brief, checks: brief.evidence.find((e) => e.name === "Checks")! };
    };
    const before = await ask();
    assert.deepEqual([before.result.stale, before.checks.tone], [false, "ok"], before.checks.text);

    s.github.silent = [SITE];
    const out = await ask();
    assert.deepEqual([out.result.stale, out.result.prs?.total], [true, 2], "the earlier entry stays in view");
    for (const name of ["Checks", "Review", "Merge"]) assert.notEqual(out.brief.evidence.find((e) => e.name === name)!.tone, "ok", name);
    assert.match(out.checks.text, /not read afresh/);
    assert.notEqual(out.brief.verdict.kind, "accept");
    // God Mode hears which repository is missing. The merged PR/MR's own page still answered, so its
    // row is not marked.
    const spoken = await taskChecks(s.ctx, { task: ID }, s.github.runner());
    assert.equal(spoken.checks, "passing");
    assert.match(spoken.prs!.unread!, /acme\/site/);
    assert.deepEqual(spoken.prs!.list.map((row) => [row.pr, row.checks]).sort(), [["#41", "passing"], ["acme/site#16", "passing"]]);

    s.github.silent = [];
    const back = await ask();
    assert.deepEqual([back.result.stale, back.checks.tone], [false, "ok"], back.checks.text);
  } finally {
    s.stop();
  }
});

test("another repository's PR/MR whose page stops answering is marked cached in God Mode's result", async () => {
  const s = await world();
  try {
    const { run, own } = await merged41(s);
    await s.sync().record([{ op_id: "op-review", kind: "transition", id: ID, to: "review", run_id: run.run_id, run_pr: PR_URL(41), at: new Date().toISOString() }]).outcomes;
    s.github.prs = [own, pr(16, { repo: SITE, head: run.branch })];
    const spoken = async () => {
      await s.dashboard.cards.readAnew(s.space(), s.taskOf(ID));
      const answer = await taskChecks(s.ctx, { task: ID }, s.github.runner());
      return { unread: answer.prs?.unread, rows: answer.prs?.list.map((row) => [row.pr, row.checks]).sort() };
    };
    assert.deepEqual(await spoken(), { unread: undefined, rows: [["#41", "passing"], ["acme/site#16", "passing"]] });

    s.github.silent = [SITE];
    s.github.unreadable = [16];
    const out = await spoken();
    // The gap once, with the count of the other two.
    assert.match(out.unread!, /^acme\/site#16 could not be read: [^;]+ \(\+2\)$/);
    assert.deepEqual(out.rows, [["#41", "passing"], ["acme/site#16", "passing (cached)"]]);
  } finally {
    s.stop();
  }
});

/** A card in review whose own #41 and the site's #16 are merged, both passing and approved. */
async function twoMerged(s: World) {
  const { run, own } = await merged41(s);
  await s.sync().record([{ op_id: "op-review", kind: "transition", id: ID, to: "review", run_id: run.run_id, run_pr: PR_URL(41), at: new Date().toISOString() }]).outcomes;
  const approved = { review: "APPROVED" as const };
  s.github.prs = [{ ...own, ...approved }, { ...pr(16, { repo: SITE, head: run.branch, state: "MERGED", mergedAt: minutes(61) }), ...approved }];
  await s.dashboard.cards.readAnew(s.space(), s.taskOf(ID));
}

/** What the task screen and God Mode's two reads say of the card as it is read now. */
async function readbacks(s: World) {
  const result = await taskResult(s.ctx, { task: ID }, s.github.runner());
  const brief = acceptanceBrief({ pr: null, prs: result.prs, merged: [], acceptance: [{ text: "Code works", done: true }], result });
  const spoken = await taskChecks(s.ctx, { task: ID }, s.github.runner());
  assert.deepEqual(tasksResultRpc.output.parse(spoken), spoken);
  const check = await acceptCheck(s.ctx, { task: ID }, s.github.runner());
  const tones = ["Checks", "Review", "Merge"].map((name) => brief.evidence.find((e) => e.name === name)!.tone);
  return { result, brief, tones, spoken, check };
}

test("a repository unmapped after a good reading: its entries stay in view as cached and never make the card ready to accept", async () => {
  const s = await world();
  try {
    await twoMerged(s);
    const before = await readbacks(s);
    assert.deepEqual([before.tones, before.brief.verdict.kind, before.spoken.prs?.unread], [["ok", "ok", "ok"], "accept", undefined], before.brief.verdict.reasons.join("; "));

    s.dashboard.updateMapping([{ projectId: "prj_core", name: "core", remote: "https://github.com/acme/core", rootPath: s.roots.core }]);
    const reading = await s.dashboard.cards.readAnew(s.space(), s.taskOf(ID));
    assert.deepEqual([reading!.unread, reading!.cached], [[], [PR_URL(16, SITE)]]);
    const gone = await readbacks(s);
    assert.deepEqual([gone.result.stale, gone.result.prs?.total, gone.tones, gone.brief.verdict.kind], [false, 2, ["unknown", "unknown", "unknown"], "check"]);
    assert.match(gone.brief.evidence.find((e) => e.name === "Checks")!.text, /acme\/site#16 checks passing at \w+ \(cached/);
    assert.doesNotMatch(gone.brief.evidence.find((e) => e.name === "Checks")!.text, /#41 checks passing at \w+ \(cached/);
    // God Mode: the own PR stays current, also in its row, and the retained one is marked.
    assert.deepEqual([gone.spoken.checks, gone.spoken.prs?.summary], ["passing", "2 of 2 merged, not confirmed"]);
    assert.match(gone.spoken.prs!.unread!, /^cached, repository not read now: acme\/site#16/);
    assert.deepEqual(gone.spoken.prs!.list.map((row) => [row.pr, row.checks]).sort(), [["#41", "passing"], ["acme/site#16", "passing (cached)"]]);
    assert.match(gone.check.result, /^PR #41 merged, checks passing, review approved; not confirmed: cached, repository not read now: acme\/site#16$/);

    s.dashboard.updateMapping([
      { projectId: "prj_core", name: "core", remote: "https://github.com/acme/core", rootPath: s.roots.core },
      { projectId: "prj_site", name: "site", remote: "git@github.com:acme/site.git", rootPath: s.roots.site },
    ]);
    await s.dashboard.cards.readAnew(s.space(), s.taskOf(ID));
    const back = await readbacks(s);
    assert.deepEqual([back.tones, back.brief.verdict.kind, back.spoken.prs?.unread], [["ok", "ok", "ok"], "accept", undefined], back.brief.verdict.reasons.join("; "));
  } finally {
    s.stop();
  }
});

test("a read that outlasts its wait is said in God Mode's result and acceptance readbacks, until a reading arrives", async () => {
  const s = await world();
  try {
    await twoMerged(s);
    // The real `within` and `read` with the wait cut short; only the gathering never answers.
    const cards = s.dashboard.cards as any;
    const real = { within: cards.within, gather: cards.gather, fresh: cards.fresh };
    let arrive!: () => void;
    const last = cards.latest(s.space(), s.taskOf(ID));
    cards.within = (space: unknown, task: unknown) => real.within.call(cards, space, task, 1);
    cards.fresh = () => undefined;
    cards.gather = () => new Promise((resolve) => (arrive = () => resolve(last)));
    const late = await readbacks(s);
    assert.deepEqual([late.result.stale, late.brief.verdict.kind], [true, "check"]);
    assert.deepEqual([late.spoken.pr, late.spoken.checks, late.spoken.review, late.spoken.error], ["#41", "passing", "approved", ""], "the own PR just read is kept");
    assert.equal(late.spoken.prs?.summary, "2 of 2 merged, not confirmed");
    assert.match(late.spoken.prs!.unread!, /^the card's other PR\/MRs were not read afresh/);
    assert.deepEqual(late.spoken.prs!.list.map((row) => [row.pr, row.checks]).sort(), [["#41", "passing"], ["acme/site#16", "passing (cached)"]]);
    assert.match(late.check.result, /^PR #41 merged, checks passing, review approved; not confirmed: the card's other PR\/MRs were not read afresh$/);

    arrive();
    await settled(() => cards.reading.size === 0);
    Object.assign(cards, real);
    const back = await readbacks(s);
    assert.deepEqual([back.result.stale, back.brief.verdict.kind, back.spoken.prs?.summary], [false, "accept", "2 of 2 merged"]);
    assert.doesNotMatch(back.check.result, /not confirmed/);
  } finally {
    s.stop();
  }
});

test("a late reading is not said of a card with nothing beside its own PR/MR, nor is a failed read of that one", async () => {
  const s = await world();
  try {
    const { own } = await merged41(s);
    s.github.prs = [own];
    await s.sync().record([{ op_id: "op-review", kind: "transition", id: ID, to: "review", run_id: s.taskOf(ID).run_id!, run_pr: PR_URL(41), at: new Date().toISOString() }]).outcomes;
    const spoken = () => taskChecks(s.ctx, { task: ID }, s.github.runner());

    // A space of one project, before any Paseo client said hello: the card's PR/MRs are not looked for.
    const cards = s.dashboard.cards as any;
    const projects = s.sync().plan.space!.projects;
    const { core, ...rest } = projects;
    const real = { read: cards.read, latest: cards.latest, fresh: cards.fresh };
    cards.read = () => Promise.resolve(undefined);
    cards.latest = () => undefined;
    cards.fresh = () => undefined;
    for (const key of Object.keys(rest)) delete projects[key];
    const alone = await spoken();
    assert.deepEqual([alone.checks, alone.prs], ["passing", undefined]);
    assert.doesNotMatch((await acceptCheck(s.ctx, { task: ID }, s.github.runner())).result, /not confirmed/);
    // Nor when that own PR/MR cannot be read: the read-back says so of it, and there is no other.
    s.github.unreadable = [41];
    assert.equal((await spoken()).prs, undefined);
    assert.doesNotMatch((await acceptCheck(s.ctx, { task: ID }, s.github.runner())).result, /not confirmed/);
    s.github.unreadable = [];

    // With another repository in the space there is something left unconfirmed.
    Object.assign(projects, rest);
    assert.equal((await spoken()).prs?.summary, "other PR/MRs not confirmed");

    // The card's reading could not read the own PR/MR, which the result then read itself.
    Object.assign(cards, real);
    const reading = { run: s.taskOf(ID).run_id!, key: "", at: new Date().toISOString(), prs: [], unread: ["acme/core#41 could not be read: no"], blind: [], notes: [], failed: { [prKey(PR_URL(41))]: "acme/core#41 could not be read: no" } };
    cards.latest = () => reading;
    cards.fresh = () => reading;
    assert.equal((await spoken()).prs, undefined);
    assert.doesNotMatch((await acceptCheck(s.ctx, { task: ID }, s.github.runner())).result, /not confirmed/);
    // Nor when the result cannot read it either.
    s.github.unreadable = [41];
    assert.equal((await spoken()).prs, undefined);
    assert.doesNotMatch((await acceptCheck(s.ctx, { task: ID }, s.github.runner())).result, /not confirmed/);
  } finally {
    s.stop();
  }
});
