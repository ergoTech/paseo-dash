// Preloaded by `npm test`, and imported by every test file and helper that uses os.tmpdir(), so a
// bare `node --test <file>` cleans up too.
// Tests create scratch directories through os.tmpdir() and never remove them. This gives each
// test process its own scratch root, points TMPDIR at it (os.tmpdir() reads TMPDIR on every call,
// and child processes such as git inherit it), and removes the root when the process ends.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Keep the prefix short: a unix socket path (<dataDir>/agent-tools.sock) is limited to 104 bytes on macOS.
const root = mkdtempSync(join(tmpdir(), "pd-t-"));
process.env.TMPDIR = root;

let removed = false;
const cleanup = () => {
  if (removed) return;
  removed = true;
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Best effort: a leftover scratch root must not change the test result.
  }
};

// "exit" covers pass, fail and uncaught errors. Signals skip it, so turn them into a normal exit.
process.on("exit", cleanup);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    cleanup();
    process.exit(128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 })[signal]);
  });
}
