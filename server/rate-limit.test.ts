import { test } from "node:test";
import assert from "node:assert/strict";
import { backoffMs, floorVerdict, isRateLimit, type ProviderUsage, readProviderUsage, readUsage, resetFrom, type UsageAccount, USAGE_FRESH_MS } from "./rate-limit.ts";
import type { PaseoApi } from "./paseo.ts";

const NOW = new Date("2026-11-15T10:20:00.000Z");

test("a usage or rate limit is told from other failures", () => {
  for (const text of ["Claude AI usage limit reached|1763215200", "5-hour limit reached ∙ resets 3pm", "You've hit your limit · resets 7pm (Europe/Kyiv)", "API Error: 429 Too Many Requests", "rate_limit_error", "rate limited"]) {
    assert.equal(isRateLimit(text), true, text);
  }
  for (const text of ["Context limit reached", "API Error: 529 Overloaded", "the agent stopped with an error", undefined]) {
    assert.equal(isRateLimit(text), false, String(text));
  }
});

test("the reset an error names: a Unix time, or a clock time in its zone, read as its next occurrence", () => {
  assert.equal(resetFrom("Claude AI usage limit reached|1763215200", new Date("2025-11-15T10:00:00Z"))?.toISOString(), "2025-11-15T14:00:00.000Z");
  // 10:20 UTC is 12:20 in Kyiv: 7pm there is 17:00 UTC the same day.
  assert.equal(resetFrom("You've hit your limit · resets 7pm (Europe/Kyiv)", NOW)?.toISOString(), "2026-11-15T17:00:00.000Z");
  // 11:30am Kyiv has passed: the next one is tomorrow.
  assert.equal(resetFrom("resets 11:30am (Europe/Kyiv)", NOW)?.toISOString(), "2026-11-16T09:30:00.000Z");
  assert.equal(resetFrom("resets 3pm (UTC)", NOW)?.toISOString(), "2026-11-15T15:00:00.000Z");
  assert.equal(resetFrom("resets 7pm (Mars/Olympus)", NOW), undefined, "a zone that is none");
  assert.equal(resetFrom("usage limit reached|1000000000", NOW), undefined, "a reset in the past");
  assert.equal(resetFrom("rate limited", NOW), undefined);
});

test("the backoff grows with each hold in a row, up to its last step", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 9].map((n) => backoffMs(n) / 60_000), [15, 30, 60, 120, 240, 240]);
});

test("Paseo's usage report: a window used up gives its reset; off, missing or slow says so", async () => {
  const paseo = (listUsage: (() => Promise<unknown>) | undefined) => ({ providers: { listUsage } }) as unknown as PaseoApi;
  const report = (providers: unknown[]) => paseo(async () => ({ providers }));
  assert.deepEqual(
    await readUsage(report([{ providerId: "claude", status: "available", windows: [{ label: "5-hour", usedPct: 100, resetsAt: "2026-11-15T12:00:00Z" }, { label: "weekly", usedPct: 40, resetsAt: "2026-11-20T00:00:00Z" }] }]), "claude", NOW),
    { resetsAt: new Date("2026-11-15T12:00:00Z"), window: "5-hour" },
  );
  assert.deepEqual(await readUsage(report([{ providerId: "claude", status: "available", windows: [{ label: "5-hour", usedPct: 12 }] }]), "claude", NOW), { clear: true });
  assert.deepEqual(await readUsage(report([{ providerId: "codex", status: "available", windows: [] }]), "claude", NOW), { unavailable: "the usage report has no claude" });
  assert.deepEqual(await readUsage(report([{ providerId: "claude", status: "unavailable", error: "token expired", windows: [] }]), "claude", NOW), { unavailable: "token expired" });
  assert.deepEqual(
    await readUsage(paseo(async () => Promise.reject(new Error("Usage is off on this host."))), "claude", NOW),
    { unavailable: "Usage is off on this host." },
  );
  assert.deepEqual(await readUsage(paseo(undefined), "claude", NOW), { unavailable: "this Paseo has no usage report" });
});

const left = (label: string, remainingPct: number | undefined, resetsAt?: string) => ({ label, remainingPct, usedPct: remainingPct === undefined ? undefined : 100 - remainingPct, ...(resetsAt ? { resetsAt: new Date(resetsAt) } : {}) });
const account = (windows: UsageAccount["windows"], more: Partial<UsageAccount> = {}): UsageAccount => ({ name: "Claude", error: "", windows, readAt: new Date(NOW.getTime() - 60_000), ...more });
const verdict = (accounts: UsageAccount[], floor = 80) => floorVerdict({ accounts }, "claude", floor, NOW);

test("the usage floor: a start goes while every window has at least that much left, and waits naming each one that has not", () => {
  const session = left("Session", 95, "2026-11-15T14:00:00Z");
  assert.deepEqual(verdict([account([session, left("Weekly", 80, "2026-11-20T00:00:00Z")])]), {
    hold: "",
    left: "claude: Session 95% left, resets 2026-11-15T14:00:00.000Z; Weekly 80% left, resets 2026-11-20T00:00:00.000Z. Source: Paseo's usage report, read 2026-11-15T10:19:00.000Z, 1 min old; whether a new agent uses this account is unknown",
  });
  assert.equal(
    verdict([account([session, left("Weekly", 71, "2026-11-20T00:00:00Z")])]).hold,
    "claude has less of its usage limit left than the 80% automatic starts need (Settings → Autopilot): Weekly 71% left, resets 2026-11-20T00:00:00.000Z. Source: Paseo's usage report, read 2026-11-15T10:19:00.000Z, 1 min old; whether a new agent uses this account is unknown",
  );
  assert.match(verdict([account([left("Session", 10), left("Weekly", 71)])]).hold, /: Session 10% left, no reset time given; Weekly 71% left, no reset time given\. Source: /, "each window short of it");
  assert.match(verdict([account([left("Weekly", 79.96)])]).hold, /Weekly 79\.9% left/, "never rounded up to the floor it misses");
  assert.deepEqual(verdict([account([left("Weekly", 0)])], 0), { hold: "", left: "" }, "0: off");
  assert.deepEqual(floorVerdict({ unavailable: "Usage is off on this host." }, "claude", 0, NOW), { hold: "", left: "" });
});

test("the usage floor: a window past its reset since the reading has started over", () => {
  assert.equal(verdict([account([left("Session", 5, "2026-11-15T10:19:30Z"), left("Weekly", 90)])]).hold, "");
  assert.match(verdict([account([left("Session", 5, "2026-11-15T10:20:01Z")])]).hold, /Session 5% left/, "a second before the reset it still holds");
  assert.match(verdict([account([left("Session", 5, "2026-11-15T09:00:00Z")])]).hold, /Session 5% left/, "a reading made after that reset is what is left now");
});

test("the usage floor: only the default account counts, the first one listed, and it is named when there are several", () => {
  const home = account([left("Weekly", 90)], { name: "Claude (anna@example.com)" });
  const spent = account([left("Weekly", 18)], { name: "Claude (team)" });
  assert.deepEqual(verdict([home, spent]), { hold: "", left: "claude: Claude (a…@example.com), the first of 2 accounts listed: Weekly 90% left, no reset time given. Source: Paseo's usage report, read 2026-11-15T10:19:00.000Z, 1 min old; whether a new agent uses this account is unknown" }, "another account short of it holds nothing; the address is not spelled out");
  assert.equal(verdict([home, account([], { name: "Claude (team)", error: "Login expired" })]).hold, "", "nor does one that cannot be read");
  assert.match(verdict([spent, home]).hold, /: Claude \(team\), the first of 2 accounts listed: Weekly 18% left, no reset time given\. Source: /, "what another account has left lets nothing go");
  assert.match(verdict([account([], { name: "Claude (team)", error: "Login expired" }), home]).hold, /unknown: Claude \(team\), the first of 2 accounts listed: Login expired\. Check that login/);
  assert.equal(verdict([account([left("Weekly", 95)], { name: "Claude (team)" })]).left, "claude: Claude (team): Weekly 95% left, no reset time given. Source: Paseo's usage report, read 2026-11-15T10:19:00.000Z, 1 min old; whether a new agent uses this account is unknown", "named when alone too: the own login may have dropped out of the report");
  assert.match(verdict([]).hold, /unknown: the usage report lists no account\./);
});

test("the usage floor: what is left being unknown holds the start, and the text says what to do", () => {
  const why = (usage: ProviderUsage) => floorVerdict(usage, "claude", 80, NOW);
  // As the client of Paseo 0.21.4 words it.
  assert.deepEqual(why({ unavailable: "Usage is off on this host. requestType=provider.usage.list.request code=provider_usage_list_failed" }), {
    hold: "automatic claude starts need at least 80% of its usage limit left, and what is left is unknown: Usage is off on this host. Open Plan usage in Paseo and press Turn on, or turn the usage floor off (Settings → Autopilot). Source: Paseo's usage report",
    left: "",
  });
  assert.match(why({ unavailable: "this Paseo has no usage report" }).hold, /unknown: this Paseo has no usage report\. Check Plan usage/);
  assert.match(why({ unavailable: "the usage report has no claude" }).hold, /a provider you added yourself is not listed there/);
  assert.match(verdict([account([left("Weekly", 99)], { error: "token of anna@example.com expired" })]).hold, /unknown: token of a…@example\.com expired/);
  assert.match(verdict([account([left("Weekly", 99)], { readAt: undefined })]).hold, /does not say when it was read/);
  assert.match(verdict([account([left("Weekly", 99)], { readAt: new Date(NOW.getTime() - USAGE_FRESH_MS - 1) })]).hold, /the oldest reading in Paseo's usage report is from 2026-11-15T09:49:59\.999Z, over 30 min ago, and Paseo does not say which provider's it is\. Press Refresh/);
  assert.equal(verdict([account([left("Weekly", 99)], { readAt: new Date(NOW.getTime() - USAGE_FRESH_MS) })]).hold, "");
  assert.match(verdict([account([left("Weekly", 99)], { readAt: new Date(NOW.getTime() + 3_600_000) })]).hold, /read at 2026-11-15T11:20:00\.000Z, which is in the future/);
  assert.match(verdict([account([])]).hold, /has no window with a limit/);
  assert.match(verdict([account([left("Session", 99), left("Weekly · Opus", undefined)])]).hold, /gives no percent for Weekly · Opus/);
});

test("Paseo's usage report by account: the percent left as given or worked out, the reset, and the time it was read", async () => {
  const listUsage = async () => ({
    fetchedAt: "2026-11-15T10:00:00Z",
    providers: [
      { providerId: "claude", displayName: "Claude (home)", status: "available", windows: [{ label: "Session", usedPct: 12, remainingPct: 88, resetsAt: "2026-11-15T12:00:00Z" }, { label: "Weekly", usedPct: 130 }, { label: "Weekly · Opus", usedPct: null, remainingPct: null, resetsAt: null }] },
      { providerId: "claude", displayName: "Claude (team)", status: "error", error: "Rate limited by Claude", fetchedAt: "2026-11-15T10:10:00Z", windows: [] },
      { providerId: "codex", status: "available", windows: [] },
    ],
  });
  assert.deepEqual(await readProviderUsage({ providers: { listUsage } } as unknown as PaseoApi, "claude"), {
    accounts: [
      {
        name: "Claude (home)",
        error: "",
        windows: [
          { label: "Session", usedPct: 12, remainingPct: 88, resetsAt: new Date("2026-11-15T12:00:00Z") },
          { label: "Weekly", usedPct: 130, remainingPct: 0, resetsAt: undefined },
          { label: "Weekly · Opus", usedPct: undefined, remainingPct: undefined, resetsAt: undefined },
        ],
        readAt: new Date("2026-11-15T10:00:00Z"),
      },
      { name: "Claude (team)", error: "Rate limited by Claude", windows: [], readAt: new Date("2026-11-15T10:10:00Z") },
    ],
  });
});
