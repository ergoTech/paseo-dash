import "../scripts/test-tmp.mjs";

import type { PluginRpcContract } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import contribute from "../index.server.ts";
import { withOwnClient } from "./own-client.ts";

const ENDED = "Caller-scoped context.paseo cannot be used after its handler returned";

type Handler = (input: unknown, context: unknown) => Promise<unknown>;

/**
 * A Paseo client that records what is asked of it and answers on a later turn, as a daemon does.
 * `revoke` makes it behave like a caller's client after its handler returned: whatever is still
 * pending, and whatever is asked later, fails.
 */
function fakePaseo() {
  const calls: string[] = [];
  let revoked = false;
  const answer = <T>(name: string, value: T) => () => {
    calls.push(name);
    return new Promise<T>((resolve, reject) => setImmediate(() => (revoked ? reject(new Error(ENDED)) : resolve(value))));
  };
  const paseo = {
    projects: { list: answer("projects.list", { projects: [] }) },
    agents: { list: answer("agents.list", { entries: [], pageInfo: {} }) },
    providers: { listAvailable: answer("providers.listAvailable", { providers: [] }) },
    config: { get: answer("config.get", { config: {} }) },
    workspaces: { list: answer("workspaces.list", { entries: [], pageInfo: {} }) },
  };
  return { paseo, calls, revoke: () => void (revoked = true) };
}

/** Runs the plugin's server entry in a throwaway Paseo home, as the host does. */
async function host(own: unknown, run: (call: (name: string, caller: unknown, input?: unknown) => Promise<unknown>, contracts: PluginRpcContract[]) => Promise<void>): Promise<void> {
  const before = process.env.PASEO_HOME;
  process.env.PASEO_HOME = mkdtempSync(join(tmpdir(), "pd-"));
  const handlers = new Map<string, Handler>();
  const contracts: PluginRpcContract[] = [];
  const server = {
    ...(own ? { paseo: own } : {}),
    handle: (contract: PluginRpcContract, handler: Handler) => {
      contracts.push(contract);
      handlers.set(contract.name, handler);
    },
    on: () => () => undefined,
    before: () => () => undefined,
  };
  const cleanup = contribute(server as unknown as PluginServerContext) as () => void;
  try {
    await run((name, caller, input = {}) => handlers.get(name)!(input, { paseo: caller }), contracts);
  } finally {
    cleanup();
    if (before === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = before;
  }
}

const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 50));

test("every handler is given the plugin's own client and the rest of its call's context", async () => {
  const handlers: Handler[] = [];
  const server = { paseo: "own", handle: (_contract: unknown, handler: Handler) => void handlers.push(handler) };
  const wrapped = withOwnClient(server as unknown as PluginServerContext);
  wrapped.handle({ name: "any" } as never, ((input: unknown, context: unknown) => ({ input, context })) as never);
  assert.deepEqual(await handlers[0]!(1, { paseo: "caller", account: "a" }), { input: 1, context: { paseo: "own", account: "a" } });
});

test("index.server.ts registers no handler on the host as it was given", () => {
  // Hooks are handed the plugin's own client by Paseo itself; only handlers need the wrapped context.
  const source = readFileSync(new URL("../index.server.ts", import.meta.url), "utf8");
  assert.match(source, /const server = withOwnClient\(host\);/);
  assert.doesNotMatch(source, /\bhost\.handle\b/);
});

test("after hello, a later read goes through the plugin's own client, not a caller's", async () => {
  const own = fakePaseo();
  const caller = fakePaseo();
  await host(own.paseo, async (call) => {
    // hello reads this machine's projects and does not wait for them.
    await call("dashboard.hello", caller.paseo);
    caller.revoke();
    await settled();
    // Answered from the client the dashboard kept, after the first call is long over.
    const options = (await call("autopilot.start-options", fakePaseo().paseo)) as { error: string };
    assert.ok(!options.error.includes(ENDED), options.error);
  });
  assert.deepEqual(caller.calls, [], "the caller's client was never asked anything");
  assert.ok(own.calls.includes("projects.list"), "the projects were read through the plugin's own client");
});

test("a host without its own client leaves the handler's in place", async () => {
  const caller = fakePaseo();
  await host(undefined, async (call) => {
    await call("dashboard.hello", caller.paseo);
    await settled();
  });
  assert.ok(caller.calls.includes("projects.list"));
});

test("no RPC asks for less than owner access, which using the plugin's own client relies on", async () => {
  await host(fakePaseo().paseo, async (_call, contracts) => {
    assert.ok(contracts.length > 0);
    const weaker = contracts.filter((contract) => (contract as { permissions?: unknown }).permissions !== undefined);
    assert.deepEqual(weaker.map((contract) => contract.name), []);
  });
});
