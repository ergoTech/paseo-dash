import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/**
 * Read-only check of this Mac's OpenCode before a pilot start (docs/model-routing.md):
 *
 *   node scripts/opencode-preflight.ts
 *
 * It runs `opencode --version`, `opencode auth list`, `opencode models` and `paseo provider ls`, and
 * says only what is safe to say: provider names, where each credential comes from, how many models
 * each provider offers. It never prints an account name, a key or a password, and starts no model.
 * Exit code 1 when a route the pilot must not use is present:
 * - a credential read from the environment (`GEMINI_API_KEY` makes OpenCode's google/* models the
 *   paid API, not a subscription): restart OpenCode's service without it, see the document;
 * - any model of the google/* route.
 */

export interface Credential {
  name: string;
  source: string;
}

/** `opencode auth list` rows: name, account, source, separated by two or more spaces; the account is dropped here. */
export function parseCredentials(text: string): Credential[] {
  return text
    .split("\n")
    .map((line) => line.trim().split(/\s{2,}/))
    .filter((cells) => cells.length >= 3 && cells[0])
    .map((cells) => ({ name: cells[0]!, source: cells.at(-1)! }));
}

/** Models offered per provider (the part of `provider/model` before the first slash). */
export function countModels(text: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const line of text.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const provider = line.split("/")[0]!;
    counts[provider] = (counts[provider] ?? 0) + 1;
  }
  return counts;
}

export interface Findings {
  lines: string[];
  failed: string[];
}

export function judge(input: { version: string; credentials: Credential[]; models: Record<string, number>; paseo: { enabled: string; status: string } | undefined }): Findings {
  const lines = [`opencode ${input.version}`];
  const failed: string[] = [];
  for (const c of input.credentials) {
    lines.push(`credential: ${c.name} (${c.source})`);
    if (c.source === "environment") failed.push(`credential «${c.name}» comes from the environment: its models are the paid API, not a subscription`);
  }
  lines.push(`models: ${Object.entries(input.models).map(([p, n]) => `${p} ${n}`).join(", ") || "none"}`);
  if (input.models.google) failed.push(`${input.models.google} models of the google/* route are offered`);
  if (!input.models["opencode-go"]) lines.push("note: no opencode-go models are offered (not signed in to OpenCode Go?)");
  lines.push(input.paseo ? `paseo provider opencode: ${input.paseo.enabled}, ${input.paseo.status}` : "paseo provider opencode: not listed");
  if (!input.paseo || input.paseo.enabled !== "Enabled" || input.paseo.status !== "available") lines.push("note: Paseo's opencode provider is not enabled and available yet (Settings → Providers)");
  return { lines, failed };
}

const run = (command: string, args: string[]) => execFileSync(command, args, { encoding: "utf8", timeout: 30_000 });

function main(): number {
  const paseoRows = JSON.parse(run("paseo", ["provider", "ls", "--json"])) as { provider: string; enabled: string; status: string }[];
  const row = paseoRows.find((r) => r.provider === "opencode");
  const { lines, failed } = judge({
    version: run("opencode", ["--version"]).trim().replace(/^opencode\s+/, ""),
    credentials: parseCredentials(run("opencode", ["auth", "list"])),
    models: countModels(run("opencode", ["models"])),
    paseo: row && { enabled: row.enabled, status: row.status },
  });
  for (const line of lines) console.log(line);
  for (const why of failed) console.log(`FAIL: ${why}`);
  console.log(failed.length ? "preflight: FAILED" : "preflight: ok (no paid or forbidden route; provider notes above)");
  return failed.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exit(main());
