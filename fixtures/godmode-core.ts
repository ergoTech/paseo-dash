import { existsSync } from "node:fs";
import { join } from "node:path";

/** Where a God Mode checkout keeps its parser and tools: `server/core` since 1.x, `gpt-site/core` before. */
export function godModeCore(checkout: string): string {
  const current = join(checkout, "server/core");
  return existsSync(join(current, "capabilities.mjs")) ? current : join(checkout, "gpt-site/core");
}
