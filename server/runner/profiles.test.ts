import { test } from "node:test";
import assert from "node:assert/strict";
import type { PaseoApi } from "../paseo.ts";
import { Profiles } from "./profiles.ts";
import { pickForTask } from "./model-policy.ts";

/** Paseo as `Profiles` reads it: the config's profiles, the providers listed, and each provider's models. */
function paseoWith(options: {
  profiles?: Record<string, unknown>[];
  providers: { provider: string; available: boolean; error?: string | null }[];
  models: Record<string, { id: string; label?: string; isDefault?: boolean; thinkingOptions?: { id: string; isDefault?: boolean }[] }[]>;
}): PaseoApi {
  return {
    config: { get: async () => ({ config: { agentProfiles: options.profiles ?? [] } }) },
    providers: {
      listAvailable: async () => ({ providers: options.providers }),
      listModels: async (provider: string) => {
        if (!options.models[provider]) throw new Error(`Provider ${provider} is disabled`);
        return { models: options.models[provider] };
      },
      snapshot: async () => ({ entries: [{ provider: "codex", status: "ready", defaultModeId: "build", modes: [{ id: "build", label: "Build" }] }] }),
    },
  } as unknown as PaseoApi;
}

const CODEX = [
  { id: "gpt-5.5-codex", label: "GPT-5.5 Codex", isDefault: true },
  { id: "gpt-5.5-mini" },
];
const enabled = [
  { provider: "claude", available: true },
  { provider: "codex", available: true },
];

test("a profile on an available provider starts on exactly the model it names", async () => {
  const paseo = paseoWith({
    profiles: [{ id: "p1", name: "Mini", provider: "codex", model: "gpt-5.5-mini" }],
    providers: enabled,
    models: { codex: CODEX },
  });
  const choice = await new Profiles().choose(paseo, { task: "Mini" });
  assert.ok(choice.ok);
  assert.equal(choice.settings.provider, "codex/gpt-5.5-mini");
  assert.equal(choice.settings.modelId, "gpt-5.5-mini");
  // The chosen model is the first chip; the provider's default may follow as the other one.
  assert.equal(choice.settings.models[0]?.id, "gpt-5.5-mini");
});

test("a profile on a provider that is off is refused with the way to turn it on, and nothing falls back", async () => {
  const profiles = [{ id: "p1", name: "Mini", provider: "codex", model: "gpt-5.5-mini" }];
  // Not listed at all: how Paseo reports a disabled provider.
  const notListed = await new Profiles().choose(paseoWith({ profiles, providers: [{ provider: "claude", available: true }], models: {} }), { task: "Mini" });
  assert.ok(!notListed.ok);
  assert.match(notListed.error, /«codex» is not available on this Mac \(Paseo does not list it among the enabled providers\)\. Enable or fix it in Paseo's Settings → Providers\. Nothing was started; no other provider or model was used instead\./);
  // Listed, but not usable: its own reason comes along.
  const broken = await new Profiles().choose(
    paseoWith({ profiles, providers: [{ provider: "claude", available: true }, { provider: "codex", available: false, error: "codex did not answer" }], models: {} }),
    { task: "Mini" },
  );
  assert.ok(!broken.ok);
  assert.match(broken.error, /Paseo lists it as unavailable: codex did not answer/);
});

test("a model picked at the start that the provider does not offer is refused, naming what it does offer, not guessed", async () => {
  const paseo = paseoWith({ profiles: [{ id: "p1", name: "Plain", provider: "codex" }], providers: enabled, models: { codex: CODEX } });
  const missing = await new Profiles().choose(paseo, { task: "Plain", model: "lmstudio/qwen3-coder-30b" });
  assert.ok(!missing.ok);
  assert.match(missing.error, /codex offers no model «lmstudio\/qwen3-coder-30b» on this Mac; its models: gpt-5\.5-codex, gpt-5\.5-mini/);
});

test("a task naming authentication work is a complex task; a passkey localization stays clear", () => {
  const task = (title: string) => ({ title, brief: "Short.", acceptance: ["a", "b"], labels: [] as string[] });
  assert.equal(pickForTask(task("Change the authentication flow of the desktop client")).tier, "complex");
  assert.equal(pickForTask(task("Add OAuth login")).tier, "complex");
  assert.equal(pickForTask(task("Змінити автентифікацію в чаті")).tier, "complex");
  assert.equal(pickForTask(task("Localize passkey screens")).tier, "clear");
  assert.equal(pickForTask(task("Fix the author name label")).tier, "clear");
});
