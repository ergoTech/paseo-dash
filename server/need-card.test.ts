import { test } from "node:test";
import assert from "node:assert/strict";
import { repeatsRow } from "../client/need-card.ts";

const card = { task: "ERG-AAAAA", title: "Fix the sync", note: "The PR was closed without a merge" };
const item = { kind: "review", task: card.task, title: card.title, why: card.note, cards: [card] };

test("a card that says the row again is shown as its id, links and source only", () => {
  assert.equal(repeatsRow(item), true);
});

test("a card with something of its own keeps its title and its note", () => {
  assert.equal(repeatsRow({ ...item, cards: [{ ...card, note: "No merged PR/MR of the card is known" }] }), false);
  assert.equal(repeatsRow({ ...item, cards: [{ ...card, task: "ERG-BBBBB" }] }), false);
  assert.equal(repeatsRow({ ...item, cards: [{ ...card, title: "Fix the other sync" }] }), false);
  assert.equal(repeatsRow({ ...item, cards: [card, { ...card, task: "ERG-BBBBB" }] }), false);
  assert.equal(repeatsRow({ ...item, cards: [] }), false);
  assert.equal(repeatsRow({ ...item, cards: undefined }), false);
  assert.equal(repeatsRow({ ...item, kind: "merge" }), false);
});
