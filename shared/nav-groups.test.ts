import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultView, groupOf, groupTarget, groupViews, NAV_GROUPS, resolveView, viewsOf } from "./nav-groups.ts";

const layouts = [false, true].flatMap((compact) => [false, true].map((allSpaces) => ({ compact, allSpaces })));

test("classic tabs are the ones the screen had, wide and phone, one space and all", () => {
  assert.deepEqual(viewsOf({ compact: false, allSpaces: false, grouped: false }), ["board", "map", "live", "tasks", "inbox", "roadmap", "projects", "team"]);
  assert.deepEqual(viewsOf({ compact: true, allSpaces: false, grouped: false }), ["lines", "board", "features", "map", "live", "tasks", "inbox", "roadmap", "projects", "team"]);
  assert.deepEqual(viewsOf({ compact: false, allSpaces: true, grouped: false }), ["board", "map", "live", "tasks", "inbox", "roadmap"]);
  assert.deepEqual(viewsOf({ compact: true, allSpaces: true, grouped: false }), ["lines", "board", "features", "map", "live", "tasks", "inbox", "roadmap"]);
});

test("the grouping keeps every classic view, each in one group, and adds two", () => {
  for (const layout of layouts) {
    const classic = viewsOf({ ...layout, grouped: false });
    const grouped = viewsOf({ ...layout, grouped: true });
    assert.deepEqual([...grouped].sort(), [...classic, "decisions", "execution"].sort(), JSON.stringify(layout));
    assert.equal(new Set(grouped).size, grouped.length, "no view twice");
    assert.deepEqual(NAV_GROUPS.flatMap((group) => groupViews(group, { ...layout, grouped: true })), grouped);
    assert.ok(groupViews("plan", { ...layout, grouped: true }).includes("board"), "the board is in Plan");
  }
});

test("a linked view resolves to itself with the grouping on or off", () => {
  for (const layout of layouts) {
    for (const tab of viewsOf({ ...layout, grouped: false })) {
      assert.equal(resolveView(tab, { ...layout, grouped: false }), tab);
      assert.equal(resolveView(tab, { ...layout, grouped: true }), tab);
    }
  }
});

test("turning the grouping off leaves its own views for Live; before the choice is read they stay", () => {
  const layout = { compact: false, allSpaces: false };
  assert.equal(resolveView("decisions", { ...layout, grouped: false }), "live");
  assert.equal(resolveView("execution", { ...layout, grouped: false }), "live");
  assert.equal(resolveView("decisions", { ...layout, grouped: undefined }), "decisions");
  assert.equal(resolveView("execution", { ...layout, grouped: true }), "execution");
});

test("the screen still opens on the board, a phone on the lines list", () => {
  for (const layout of layouts) {
    for (const grouped of [false, true, undefined]) {
      assert.equal(resolveView(undefined, { ...layout, grouped }), defaultView(layout.compact));
      assert.equal(resolveView("nonsense", { ...layout, grouped }), defaultView(layout.compact));
    }
  }
  assert.equal(resolveView("lines", { compact: false, allSpaces: false, grouped: true }), "board", "a wide screen has no lines list");
  assert.equal(resolveView("team", { compact: false, allSpaces: true, grouped: true }), "board", "people are one space's");
});

test("a group leads to the view opened last in it, else its first; Plan's first is the default view", () => {
  const wide = { compact: false, allSpaces: false, grouped: true };
  const phone = { compact: true, allSpaces: false, grouped: true };
  assert.equal(groupTarget("decisions", undefined, wide), "decisions");
  assert.equal(groupTarget("execution", undefined, wide), "execution");
  assert.equal(groupTarget("execution", "live", wide), "live");
  assert.equal(groupTarget("plan", undefined, wide), "board");
  assert.equal(groupTarget("plan", undefined, phone), "lines");
  assert.equal(groupTarget("plan", "features", phone), "features");
  assert.equal(groupTarget("plan", "features", wide), "board", "a view the layout lost is not opened");
  assert.equal(groupTarget("releases", undefined, wide), "roadmap");
  assert.equal(groupOf("inbox"), "decisions");
  assert.equal(groupOf("live"), "execution");
});
