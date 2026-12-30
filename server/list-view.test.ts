import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeView, describeFilters, encodeView, NO_FILTERS, NO_VIEW, pickedFilters } from "../shared/list-view.ts";

const filters = { only: "ERG", mine: true, label: "bug", status: "done" as const, archived: true };

test("the filters and extents travel in the screen's location and come back", () => {
  const view = { filters, more: { "board.done": 100 } };
  assert.deepEqual(decodeView(encodeView(view)), view);
  assert.equal(encodeView(NO_VIEW), "{}", "never empty: «‹ Back» keeps the param, so nothing picked is restored too");
  assert.deepEqual(decodeView("{}"), NO_VIEW);
});

test("a hand-edited view keeps what it can", () => {
  assert.deepEqual(decodeView("not json"), NO_VIEW);
  assert.deepEqual(decodeView(JSON.stringify({ mine: "yes", status: "nope", label: 3, more: { a: -1, b: 1e9, c: 5 } })), { filters: NO_FILTERS, more: { c: 5 } });
});

test("each view says which filters it applies and which it does not", () => {
  assert.deepEqual(describeFilters("tasks", filters, " words ", false), { applied: ["space ERG", "Mine", "label bug", "status done", "matching «words»"], ignored: ["archived only"] });
  assert.deepEqual(describeFilters("live", filters, "", true), { applied: [], ignored: ["Mine", "label bug", "status done", "archived only"] });
  assert.deepEqual(describeFilters("projects", filters, "words", false), { applied: [], ignored: [] });
  assert.deepEqual(pickedFilters(NO_FILTERS, "", false), []);
});
