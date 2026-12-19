import { test } from "node:test";
import assert from "node:assert/strict";
import { acceptanceBrief, type AcceptanceInput, NEXT_FALLBACK, screenshotsIn } from "./acceptance.ts";

const base: AcceptanceInput = { pr: null, merged: [], acceptance: [], agentTexts: [] };
const delivery = (steps: { step: string; state: string; fact: string }[], next = "", next_by = "") => ({ steps, next, next_by });

test("a card with no delivery read says CI and QA are unknown, never passing", () => {
  const brief = acceptanceBrief(base);
  assert.equal(brief.ci.tone, "unknown");
  assert.equal(brief.qa.tone, "unknown");
  assert.deepEqual(brief.prs, []);
  assert.equal(brief.next.text, NEXT_FALLBACK);
});

test("a delivery read that failed is not read as an answer", () => {
  const brief = acceptanceBrief({ ...base, delivery: { ...delivery([{ step: "CI", state: "passing", fact: "checks passing" }], "merge it", "owner"), error: "no" } });
  assert.equal(brief.ci.tone, "unknown");
  assert.equal(brief.next.text, NEXT_FALLBACK);
});

test("CI that this Mac has not read, or that never ran, is unknown", () => {
  const unread = acceptanceBrief({ ...base, delivery: delivery([{ step: "CI", state: "unknown", fact: "not read here (task_result reads it)" }]) });
  assert.equal(unread.ci.tone, "unknown");
  assert.match(unread.ci.text, /^unknown/);
  const none = acceptanceBrief({ ...base, delivery: delivery([{ step: "CI", state: "none", fact: "checks none" }]) });
  assert.equal(none.ci.tone, "unknown");
});

test("CI states keep their own tone", () => {
  const tone = (state: string) => acceptanceBrief({ ...base, delivery: delivery([{ step: "CI", state, fact: `checks ${state}` }]) }).ci.tone;
  assert.equal(tone("passing"), "ok");
  assert.equal(tone("failing"), "bad");
  assert.equal(tone("pending"), "wait");
  assert.equal(tone("waiting"), "wait");
  assert.equal(tone("something else"), "unknown");
});

test("QA pending is no pass; passed and failed say so; QA cards are listed", () => {
  const qa = (state: string, cards?: { label: string; status: string; url: string }[]) => acceptanceBrief({ ...base, delivery: { ...delivery([{ step: "QA", state, fact: "x" }]), qa_cards: cards } }).qa;
  assert.equal(qa("pending").tone, "wait");
  assert.equal(qa("passed").tone, "ok");
  assert.equal(qa("failed").tone, "bad");
  assert.match(qa("pending", [{ label: "QA-1", status: "open", url: "https://t/c/1" }]).text, /QA-1 open/);
});

test("the PR/MRs shown are the card's own, once each; closed ones and mentions are left out", () => {
  const brief = acceptanceBrief({
    ...base,
    pr: { text: "!12", url: "https://git/x/-/merge_requests/12" },
    prs: {
      list: [
        { pr: "!12", url: "https://git/x/-/merge_requests/12", state: "open", checks: "passing" },
        { pr: "acme/gw!6", url: "https://git/gw/-/merge_requests/6", state: "merged", checks: "" },
        { pr: "!3", url: "https://git/x/-/merge_requests/3", state: "closed", checks: "" },
      ],
    },
    merged: [{ label: "!6", url: "https://git/gw/-/merge_requests/6" }],
  });
  assert.deepEqual(brief.prs.map((p) => p.label), ["!12", "acme/gw!6"]);
  assert.equal(brief.prs[0]!.checks, "passing");
});

test("only the lines not ticked are open", () => {
  const brief = acceptanceBrief({ ...base, acceptance: [{ text: "a", done: true }, { text: "b", done: false }] });
  assert.deepEqual(brief.open, ["b"]);
});

test("the next step is the delivery's, else the run's, else the plain two answers", () => {
  const d = delivery([], "the owner merges !12", "owner");
  assert.deepEqual(acceptanceBrief({ ...base, delivery: d, waitNext: "wait" }).next, { by: "owner", text: "the owner merges !12" });
  assert.deepEqual(acceptanceBrief({ ...base, delivery: delivery([]), waitNext: "reopen the chat" }).next, { by: "", text: "reopen the chat" });
  assert.equal(acceptanceBrief(base).next.text, NEXT_FALLBACK);
});

test("screenshots are the https image links an agent wrote; none when it wrote none", () => {
  assert.deepEqual(screenshotsIn(["no pictures here, see https://git/x/-/merge_requests/1"]), []);
  assert.deepEqual(screenshotsIn(["![live](https://cdn.example/a/live.png) and https://cdn.example/b.JPG?x=1, again https://cdn.example/a/live.png", "http://insecure/c.png"]), ["https://cdn.example/a/live.png", "https://cdn.example/b.JPG?x=1"]);
  assert.equal(screenshotsIn(Array.from({ length: 9 }, (_, i) => `https://e/${i}.png`)).length, 4);
  assert.deepEqual(acceptanceBrief({ ...base, agentTexts: ["done"] }).screenshots, []);
});

test("a green CI step is not green while another open PR/MR of the card fails or was not read", () => {
  const ok = delivery([{ step: "CI", state: "passing", fact: "checks passing" }]);
  const list = (checks: string) => ({ list: [{ pr: "!3", url: "https://git/a/3", state: "open", checks: "passing" }, { pr: "gw!6", url: "https://git/b/6", state: "open", checks }] });
  assert.equal(acceptanceBrief({ ...base, delivery: ok, prs: list("passing") }).ci.tone, "ok");
  assert.equal(acceptanceBrief({ ...base, delivery: ok, prs: list("failing") }).ci.tone, "bad");
  assert.equal(acceptanceBrief({ ...base, delivery: ok, prs: list("") }).ci.tone, "unknown");
});

test("a closed PR/MR is not the card's, also when the run names it; an incomplete list says so", () => {
  const brief = acceptanceBrief({
    ...base,
    pr: { text: "!3", url: "https://git/a/3" },
    prs: { list: [{ pr: "!3", url: "https://git/a/3", state: "closed", checks: "" }, { pr: "gw!6", url: "https://git/b/6", state: "open", checks: "" }], more: 2, unread: "gw: timed out" },
  });
  assert.deepEqual(brief.prs.map((p) => p.label), ["gw!6"]);
  assert.match(brief.prsNote, /2 more PR\/MRs not listed; not all could be read: gw: timed out/);
  assert.equal(acceptanceBrief(base).prsNote, "");
});

test("a link that only starts like an image is not one", () => {
  assert.deepEqual(screenshotsIn(["https://host/docs/a.png.html", "https://cdn.gif.example/page", "https://h/x.pngs/y"]), []);
  assert.deepEqual(screenshotsIn(["(https://h/a.png), https://h/b.webp."]), ["https://h/a.png", "https://h/b.webp"]);
});
