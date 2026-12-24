import { test } from "node:test";
import assert from "node:assert/strict";
import { acceptanceBrief, type AcceptanceInput, NEXT_FALLBACK, screenshotsIn } from "./acceptance.ts";

const base: AcceptanceInput = { pr: null, merged: [], acceptance: [] };
const delivery = (steps: { step: string; state: string; fact: string }[], next = "", next_by = "") => ({ steps, next, next_by });
const url = (n: number) => `https://git/x/-/merge_requests/${n}`;
const sha = (c: string) => c.repeat(40);
const revision = (n: number, head: string, over: Partial<{ state: string; checks: string; review: string; merged_at: string; pr: string }> = {}) => ({
  pr: `!${n}`,
  url: url(n),
  sha: sha(head),
  state: "merged",
  checks: "passing",
  review: "approved",
  merged_at: "2026-10-02T00:00:00Z",
  ...over,
});
const of = (input: Partial<AcceptanceInput>) => acceptanceBrief({ ...base, ...input });
const evidence = (input: Partial<AcceptanceInput>, name: string) => of(input).evidence.find((e) => e.name === name)!;
/** A card with everything shown to hold, which each case below breaks in one way. */
const good: Partial<AcceptanceInput> = {
  acceptance: [{ text: "a", done: true }],
  result: { revisions: [revision(1, "a")], qa: { expected: false, at: "" } },
  delivery: delivery([{ step: "QA", state: "pending", fact: "not run" }]),
  handoff: { text: "done", at: "2026-10-01T00:00:00Z", revision: sha("a") },
};

test("with everything shown the recommendation is to accept, each kind of evidence apart", () => {
  const brief = of(good);
  assert.equal(brief.verdict.kind, "accept", brief.verdict.reasons.join("; "));
  assert.deepEqual(brief.evidence.map((e) => e.name), ["Agent", "Checks", "Review", "Merge", "QA", "Build", "Publication"]);
  assert.equal(brief.evidence[0]!.tone, "info", "the agent's word is never a pass");
  assert.equal(brief.revision, "!1 at aaaaaaa");
});

test("nothing read is unknown, never a pass", () => {
  const brief = of({});
  assert.equal(brief.verdict.kind, "check");
  for (const name of ["Checks", "Review", "Merge", "QA", "Agent"]) assert.equal(brief.evidence.find((e) => e.name === name)!.tone, "unknown", name);
  assert.equal(brief.next.text, NEXT_FALLBACK);
});

test("a delivery read that failed is not read as an answer; a failed forge read passes nothing", () => {
  const failed = of({ delivery: { ...delivery([{ step: "CI", state: "passing", fact: "checks passing" }], "merge it", "owner"), error: "no" } });
  assert.equal(failed.evidence.find((e) => e.name === "Checks")!.tone, "unknown");
  assert.equal(failed.next.text, NEXT_FALLBACK);
  const stale = of({ ...good, resultStale: true });
  assert.equal(stale.verdict.kind, "check");
  assert.match(stale.evidence.find((e) => e.name === "Checks")!.text, /stale/);
});

test("each criterion says where its mark comes from", () => {
  const brief = of({
    ...good,
    acceptance: [
      { text: "claimed", done: true },
      { text: "by hand", done: true },
      { text: "open", done: false },
    ],
    claims: [{ line: "claimed", at: "2026-10-01T00:00:00Z", sha: sha("a") }],
  });
  assert.match(brief.criteria[0]!.source, /agent's assertion, at aaaaaaa, the current revision of !1/);
  assert.match(brief.criteria[1]!.source, /who ticked it .* is not recorded/);
  assert.equal(brief.criteria[2]!.source, "not ticked");
  assert.equal(brief.verdict.kind, "check");
});

test("multiple repositories: one unmerged, failing or unread PR/MR keeps the whole card from a pass", () => {
  const prs = {
    list: [
      { pr: "!1", url: url(1), state: "merged", checks: "" },
      { pr: "acme/gw!6", url: url(6), state: "open", checks: "failing" },
      { pr: "!3", url: url(3), state: "closed", checks: "" },
    ],
  };
  const brief = of({ ...good, prs, merged: [{ label: "!6", url: url(6) }] });
  assert.deepEqual(brief.prs.map((p) => p.label), ["!1", "acme/gw!6"]);
  assert.equal(brief.verdict.kind, "return");
  assert.match(brief.evidence.find((e) => e.name === "Merge")!.text, /1 of 2 merged/);
  const unread = of({ ...good, prs: { list: [], unread: "acme/gw could not be read" } });
  assert.equal(unread.evidence.find((e) => e.name === "Merge")!.tone, "unknown");
  assert.equal(unread.verdict.kind, "check");
});

test("a superseded revision: what the agent said of an older commit is stale", () => {
  const brief = of({
    ...good,
    handoff: { text: "done ![shot](https://cdn.example/a.png)", at: "2026-10-01T00:00:00Z", revision: sha("b") },
    claims: [{ line: "a", at: "2026-10-01T00:00:00Z", sha: sha("b") }],
  });
  assert.equal(brief.criteria[0]!.tone, "unknown");
  assert.match(brief.criteria[0]!.source, /superseded/);
  assert.equal(brief.evidence[0]!.tone, "unknown");
  assert.equal(brief.verdict.kind, "check");
  assert.deepEqual(brief.screenshots, [{ url: "https://cdn.example/a.png", revision: sha("b") }]);
  // With one head unread, the older commit may be it: not called superseded.
  const unread = of({ ...good, prs: { list: [{ pr: "gw!6", url: url(6), state: "merged", checks: "passing" }] }, claims: [{ line: "a", at: "x", sha: sha("b") }] });
  assert.match(unread.criteria[0]!.source, /current revision is not read/);
});

test("no CI by explicit choice is said and is not green; without the choice it asks for a check", () => {
  const revisions = [revision(1, "a", { checks: "none" })];
  const chosen = of({ ...good, result: { revisions, no_checks_ok: true, qa: { expected: false, at: "" } } });
  assert.equal(chosen.evidence.find((e) => e.name === "Checks")!.tone, "info");
  assert.match(chosen.evidence.find((e) => e.name === "Checks")!.text, /CI verified nothing/);
  assert.equal(chosen.verdict.kind, "accept");
  const notChosen = of({ ...good, result: { revisions, qa: { expected: false, at: "" } } });
  assert.equal(notChosen.evidence.find((e) => e.name === "Checks")!.tone, "unknown");
  assert.equal(notChosen.verdict.kind, "check");
});

test("QA: a failed scenario with no retest returns it, an open card or an older pass is not a pass", () => {
  const qa = (state: string, status?: string, at = "2026-10-03T00:00:00Z") => ({
    ...good,
    result: { revisions: [revision(1, "a")], qa: { expected: true, at } },
    delivery: { ...delivery([{ step: "QA", state, fact: "x" }]), ...(status ? { qa_cards: [{ label: "#024", status, url: "https://trello.com/c/a" }] } : {}) },
  });
  const missing = of(qa("passed", "failed"));
  assert.equal(missing.verdict.kind, "return");
  assert.match(missing.evidence.find((e) => e.name === "QA")!.text, /#024 failed, no retest recorded/);
  assert.equal(evidence(qa("passed", "open"), "QA").tone, "unknown");
  assert.equal(evidence(qa("passed"), "QA").tone, "ok");
  assert.match(evidence(qa("passed", undefined, "2026-10-01T00:00:00Z"), "QA").text, /stale: recorded before !1 merged/);
  assert.equal(of(qa("pending")).verdict.kind, "check");
  assert.equal(of(qa("failed")).verdict.kind, "return");
});

test("phone and watch builds are separate facts, and neither publishes", () => {
  const input = {
    ...good,
    delivery: delivery([
      { step: "APK phone", state: "available", fact: "staging: build 1111111 holds !1" },
      { step: "APK wear", state: "awaited", fact: "staging: build 2222222 does not hold !1" },
      { step: "QA", state: "pending", fact: "not run" },
      { step: "Google Play", state: "unpublished", fact: "nothing recorded" },
    ]),
  };
  assert.equal(evidence(input, "Build phone").tone, "ok");
  assert.equal(evidence(input, "Build wear").tone, "wait");
  assert.equal(evidence(input, "Publication").tone, "info");
  assert.match(of(input).verdict.reasons.join(";"), /Build wear/);
  assert.doesNotMatch(of(input).verdict.reasons.join(";"), /Build phone/);
});

test("a stage build older than the merge is stale", () => {
  const input = { ...good, delivery: delivery([{ step: "Stage", state: "older than the merge", fact: "build 1111111" }, { step: "QA", state: "pending", fact: "not run" }]) };
  assert.equal(evidence(input, "Build").tone, "unknown");
  assert.match(evidence(input, "Build").text, /^stale/);
});

test("changes requested returns it; a missing review decision only shows", () => {
  const review = (value: string) => of({ ...good, result: { revisions: [revision(1, "a", { review: value })], qa: { expected: false, at: "" } } });
  assert.equal(review("changes requested").verdict.kind, "return");
  assert.equal(review("").evidence.find((e) => e.name === "Review")!.tone, "unknown");
  assert.equal(review("").verdict.kind, "accept");
});

test("the next step is the delivery's, else the run's, else the plain two answers", () => {
  const d = delivery([], "the owner merges !12", "owner");
  assert.deepEqual(of({ delivery: d, waitNext: "wait" }).next, { by: "owner", text: "the owner merges !12" });
  assert.deepEqual(of({ delivery: delivery([]), waitNext: "reopen the chat" }).next, { by: "", text: "reopen the chat" });
});

test("screenshots are the https image links an agent wrote; a message's revision is not recorded", () => {
  assert.deepEqual(screenshotsIn(["no pictures here, see https://git/x/-/merge_requests/1"]), []);
  assert.deepEqual(screenshotsIn(["![live](https://cdn.example/a/live.png) and https://cdn.example/b.JPG?x=1, again https://cdn.example/a/live.png", "http://insecure/c.png"]), ["https://cdn.example/a/live.png", "https://cdn.example/b.JPG?x=1"]);
  assert.equal(screenshotsIn(Array.from({ length: 9 }, (_, i) => `https://e/${i}.png`)).length, 4);
  assert.deepEqual(of({ lastMessage: "https://cdn.example/m.png" }).screenshots, [{ url: "https://cdn.example/m.png", revision: "" }]);
});

test("a repository that could not be read is said even when only one PR/MR is listed", () => {
  const brief = of({ ...good, result: { ...good.result, unread: "acme/gw: no access" } });
  assert.equal(brief.verdict.kind, "check");
  assert.match(brief.evidence.find((e) => e.name === "Merge")!.text, /not all could be read: acme\/gw/);
});

test("delivery facts that were expected and could not be read, or are old, are not an empty record", () => {
  for (const input of [
    { ...good, deliveryExpected: true, delivery: undefined },
    { ...good, deliveryExpected: true, delivery: { ...good.delivery!, error: "boom" } },
    { ...good, deliveryExpected: true, deliveryStale: true },
  ]) {
    const brief = of(input);
    assert.equal(brief.verdict.kind, "check");
    for (const name of ["Build", "Publication"]) assert.equal(brief.evidence.find((e) => e.name === name)!.tone, "unknown", name);
  }
});

test("a PR/MR closed without a merge is not left out of the recommendation", () => {
  const brief = of({ ...good, prs: { list: [{ pr: "!3", url: url(3), state: "closed", checks: "" }] } });
  assert.equal(brief.verdict.kind, "check");
  assert.match(brief.evidence.find((e) => e.name === "Merge")!.text, /closed without a merge: !3/);
});
