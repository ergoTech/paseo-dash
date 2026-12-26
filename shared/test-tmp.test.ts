import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// `npm test` preloads scripts/test-tmp.mjs, a bare `node --test <file>` does not. So every test file
// and test helper that creates scratch directories imports it itself, or they stay in $TMPDIR.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CREATES_SCRATCH = /\btmpdir\(/;
const IMPORTS_CLEANUP = /^import "(\.\.\/)+scripts\/test-tmp\.mjs";$/m;

test("test files that use os.tmpdir() import the scratch cleanup", async () => {
  const missing: string[] = [];
  for (const top of ["server", "shared", "client", "fixtures", "scripts"]) {
    for (const entry of await readdir(join(ROOT, top), { recursive: true })) {
      // This file only names tmpdir() in its text.
      if (!/(\.test\.tsx?|(^|\/)testing\.ts)$/.test(entry) || entry === "test-tmp.test.ts") continue;
      const text = await readFile(join(ROOT, top, entry), "utf8");
      if (CREATES_SCRATCH.test(text) && !IMPORTS_CLEANUP.test(text)) missing.push(join(top, entry));
    }
  }
  assert.deepEqual(missing, []);
});
