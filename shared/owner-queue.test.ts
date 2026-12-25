import assert from "node:assert/strict";
import { test } from "node:test";
import { type QueueItem, seenKey, toastPlan } from "./owner-queue.ts";

const it = (id: string, ready_at = "t1", seen = false): QueueItem => ({ id, title: id, why: "", task: "", run: "", command: "", ready_when: "", ready_at, seen });

test("the first answer toasts once with the unseen total, and not at all when nothing is unseen", () => {
  assert.equal(toastPlan(undefined, [it("a"), it("b"), it("c", "t1", true)]).toast, 2);
  assert.equal(toastPlan(undefined, [it("a", "t1", true)]).toast, 0);
  assert.equal(toastPlan(undefined, []).toast, 0);
});

test("a later answer toasts only when an unseen key is new, once, with the total", () => {
  const first = toastPlan(undefined, [it("a")]);
  assert.equal(toastPlan(first.announced, [it("a")]).toast, 0, "same answer, no toast");
  const second = toastPlan(first.announced, [it("a"), it("b"), it("c")]);
  assert.equal(second.toast, 3, "one toast for two new items, with the unseen total");
  assert.equal(toastPlan(second.announced, [it("a"), it("b"), it("c")]).toast, 0);
});

test("an item that turns ready again with a new ready_at toasts again; one marked seen does not", () => {
  const first = toastPlan(undefined, [it("a")]);
  assert.equal(toastPlan(first.announced, [it("a", "t2")]).toast, 1);
  assert.equal(toastPlan(first.announced, [it("a", "t1", true), it("b", "t1", true)]).toast, 0);
  assert.ok(toastPlan(undefined, [it("a")]).announced.has(seenKey("a", "t1")));
});
