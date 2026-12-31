import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "./paseo.ts";

/**
 * Hands every RPC handler the plugin's own Paseo client in place of the caller's, where the host has
 * one.
 *
 * Paseo 0.23.2 revokes a handler's `context.paseo` once the call returns. The dashboard keeps the
 * client it is first given for its timers and follow-ups, and `hello` reads the projects without
 * making its caller wait, so with a caller's client all of that failed after the first call.
 *
 * No RPC here sets `permissions`, so each needs `daemon.manage`, which already lets a caller install
 * a plugin and so run code with an owner-level client. An RPC that asks for less must not go through
 * this. What a handler does is attributed to the plugin, not to the person who asked.
 *
 * A host without `server.paseo` (the 0.13 SDK declares none) is left as it is.
 */
export function withOwnClient(server: PluginServerContext): PluginServerContext {
  const { paseo } = server as { paseo?: PaseoApi };
  if (!paseo) return server;
  const handle: PluginServerContext["handle"] = (contract, handler) => server.handle(contract, (input, context) => handler(input, { ...context, paseo }));
  return { ...server, handle };
}
