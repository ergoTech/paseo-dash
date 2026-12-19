import { test } from "node:test";
import assert from "node:assert/strict";
import type { PaseoApi } from "../paseo.ts";
import { blockedRoute, Profiles, routeNote } from "./profiles.ts";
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
      snapshot: async () => ({ entries: [{ provider: "opencode", status: "ready", defaultModeId: "build", modes: [{ id: "build", label: "Build" }] }] }),
    },
  } as unknown as PaseoApi;
}

const GO = [
  { id: "opencode-go/glm-5.3-flash", label: "GLM-5.3 Flash" },
  { id: "opencode-go/glm-5.3", label: "GLM-5.3" },
  { id: "opencode-go/qwen3.8-max" },
];
const CATALOG = [{ id: "google/gemini-4-neon", isDefault: true }, ...GO, { id: "opencode/big-pickle" }];
const enabled = [
  { provider: "claude", available: true },
  { provider: "opencode", available: true },
];

test("a profile on OpenCode Go starts on exactly the model it names, and the confirmation says the quota is unknown", async () => {
  const paseo = paseoWith({
    profiles: [{ id: "p1", name: "Go flash", provider: "opencode", model: "opencode-go/glm-5.3-flash" }],
    providers: enabled,
    models: { opencode: CATALOG },
  });
  const choice = await new Profiles().choose(paseo, { task: "Go flash" });
  assert.ok(choice.ok);
  assert.equal(choice.settings.provider, "opencode/opencode-go/glm-5.3-flash");
  assert.equal(choice.settings.modelId, "opencode-go/glm-5.3-flash");
  assert.match(choice.settings.model, /GLM-5\.3 Flash \(opencode-go\/glm-5\.3-flash, the profile's\); quota unknown here \(Go models share one allowance, see opencode\.ai\/console\/go\)/);
  assert.deepEqual(choice.settings.models.map((m) => m.id), ["opencode-go/glm-5.3-flash"]);
});

test("a profile on a provider that is off is refused with the way to turn it on, and nothing falls back", async () => {
  const profiles = [{ id: "p1", name: "Go flash", provider: "opencode", model: "opencode-go/glm-5.3-flash" }];
  // Not listed at all: how Paseo reports a disabled provider.
  const notListed = await new Profiles().choose(paseoWith({ profiles, providers: [{ provider: "claude", available: true }], models: {} }), { task: "Go flash" });
  assert.ok(!notListed.ok);
  assert.match(notListed.error, /«opencode» is not available on this Mac \(Paseo does not list it among the enabled providers\)\. Enable or fix it in Paseo's Settings → Providers\. Nothing was started; no other provider or model was used instead\./);
  // Listed, but not usable: its own reason comes along.
  const broken = await new Profiles().choose(
    paseoWith({ profiles, providers: [{ provider: "claude", available: true }, { provider: "opencode", available: false, error: "opencode service did not answer" }], models: {} }),
    { task: "Go flash" },
  );
  assert.ok(!broken.ok);
  assert.match(broken.error, /Paseo lists it as unavailable: opencode service did not answer/);
});

test("the google/* route is never offered, named by a profile, picked at the start, or taken as the default", async () => {
  assert.match(blockedRoute("opencode", "google/gemini-4-neon") ?? "", /Gemini API key/);
  assert.equal(blockedRoute("opencode", "opencode-go/glm-5.3"), undefined);
  assert.equal(blockedRoute("claude", "google/anything"), undefined);

  const profiles = [{ id: "p1", name: "Neon", provider: "opencode", model: "google/gemini-4-neon" }, { id: "p2", name: "Plain", provider: "opencode" }];
  const paseo = paseoWith({ profiles, providers: enabled, models: { opencode: CATALOG } });
  const named = await new Profiles().choose(paseo, { task: "Neon" });
  assert.ok(!named.ok);
  assert.match(named.error, /opencode\/google\/gemini-4-neon is not used: .*Gemini API key.*no other model was used instead/);
  // Picked at the start in the confirmation.
  const picked = await new Profiles().choose(paseo, { task: "Plain", model: "google/gemini-4-neon" });
  assert.ok(!picked.ok);
  assert.match(picked.error, /is not used/);
  // The provider's declared default is that route: refused, not replaced by the next model of the list.
  const defaulted = await new Profiles().choose(paseo, { task: "Plain" });
  assert.ok(!defaulted.ok);
  assert.match(defaulted.error, /it is the provider's default, so name a model or a profile/);
  // With another default, the blocked models are not in the offer.
  const other = await new Profiles().choose(paseoWith({ profiles, providers: enabled, models: { opencode: [...GO.slice(0, 1).map((m) => ({ ...m, isDefault: true })), { id: "google/gemini-4-neon" }] } }), { task: "Plain" });
  assert.ok(other.ok);
  assert.deepEqual(other.settings.models.map((m) => m.id), ["opencode-go/glm-5.3-flash"]);
});

test("a free OpenCode route says it is for public or synthetic material; a model that is not offered is refused, not guessed", async () => {
  assert.equal(routeNote("opencode", "opencode/big-pickle"), "; free route: public or synthetic material only");
  assert.equal(routeNote("claude", "claude-sonnet-5-5"), "");
  const paseo = paseoWith({ profiles: [{ id: "p1", name: "Plain", provider: "opencode" }], providers: enabled, models: { opencode: GO } });
  const missing = await new Profiles().choose(paseo, { task: "Plain", model: "lmstudio/qwen3-coder-30b" });
  assert.ok(!missing.ok);
  assert.match(missing.error, /offers no model «lmstudio\/qwen3-coder-30b» on this Mac; its models: opencode-go\/glm-5\.3-flash/);
});

test("a task naming authentication work is a complex task; a passkey localization stays clear", () => {
  const task = (title: string) => ({ title, brief: "Short.", acceptance: ["a", "b"], labels: [] as string[] });
  assert.equal(pickForTask(task("Change the authentication flow of the desktop client")).tier, "complex");
  assert.equal(pickForTask(task("Add OAuth login")).tier, "complex");
  assert.equal(pickForTask(task("Змінити автентифікацію в чаті")).tier, "complex");
  assert.equal(pickForTask(task("Localize passkey screens")).tier, "clear");
  assert.equal(pickForTask(task("Fix the author name label")).tier, "clear");
});
