import { test } from "node:test";
import assert from "node:assert/strict";
import { countModels, judge, parseCredentials } from "./opencode-preflight.ts";

test("credentials are read without their account, and a key from the environment fails the preflight", () => {
  const credentials = parseCredentials("Gemini API key  GEMINI_API_KEY  environment\nOpenCode        someone@example.com  stored\n");
  assert.deepEqual(credentials, [{ name: "Gemini API key", source: "environment" }, { name: "OpenCode", source: "stored" }]);
  const result = judge({ version: "v2.6.4", credentials, models: { google: 2, "opencode-go": 9 }, paseo: { enabled: "Disabled", status: "unavailable" } });
  assert.equal(result.failed.length, 2);
  assert.ok(!result.lines.join("\n").includes("someone@example.com"));
});

test("with only the stored OpenCode sign-in and no google/* model the preflight passes and says what Paseo lacks", () => {
  const models = countModels("opencode-go/glm-5.3\nopencode-go/kimi-k3\nopencode/big-pickle\nlmstudio/qwen/qwen4-35b-a3b\n");
  assert.deepEqual(models, { "opencode-go": 2, opencode: 1, lmstudio: 1 });
  const result = judge({ version: "v2.6.4", credentials: [{ name: "OpenCode", source: "stored" }], models, paseo: { enabled: "Disabled", status: "unavailable" } });
  assert.deepEqual(result.failed, []);
  assert.match(result.lines.join("\n"), /not enabled and available yet \(Settings → Providers\)/);
});
