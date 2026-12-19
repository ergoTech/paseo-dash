# Model routing: who picks the model, and the OpenCode Go pilot

Status of 2026-12-19. What is checked is marked as such; what is a hypothesis or not yet checked says so.
Section 10 is the short summary of the first real benchmark: read it first.

## 1. Where each rule lives

Nothing here adds a second provider or a second policy: OpenCode is Paseo's own provider, and a start
reads its models the way it reads Claude's.

| Rule | Lives in | Code change |
|---|---|---|
| Claude pick per task: clear → Sonnet 5.5 medium, harder local → Sonnet 5.5 high, architecture / uncertain diagnosis / several repositories / migration / security / **authentication** → Opus 5.5 high | `server/runner/model-policy.ts` (the code wins over any table) | Only the authentication words are new (`authenticat`, `oauth`, `автентифікац…`); authorization and passkeys are not, so a passkey localization stays Sonnet medium. |
| A choice a person confirms | the start confirmation (model, effort, profile): beats everything below | none |
| A task's or space's profile, OpenCode candidates | Paseo's agent profiles (`agentProfiles`), named in the task's `agent_profile` or the space's `defaults.agent_profile` | none: a profile names provider, model, effort and mode, and the start passes them as they are |
| Opus advice at one decision | `consult: manual` on a Sonnet start (README, "Asking for advice on one task"): the agent writes Problem / Evidence / Attempts / Options / Question and waits; you take it to an Opus chat | none |
| Automatic pick for OpenCode models | not built, on purpose | none until the pilot has results (section 8) |

A profile always beats the Claude pick: the pick applies only where no profile applies and this Mac's
first provider is Claude. So the Claude auto-pick is unchanged during the pilot, and an OpenCode model
runs only when a profile or a person names it.

## 2. What the code now guarantees (the start, `start_check`, the confirmation)

- The model, provider and effort shown are the ones passed to `agents.create`. Where a model lists
  no effort, the line says "the provider's own".
- A profile on a provider that is off or unavailable is refused with the reason and the way to fix
  it (Paseo's Settings → Providers). Nothing starts and no other provider or model is used instead.
  Before this change such a start read as fine and failed later.
- A model that Paseo does not offer is refused, naming the models it does offer. A model is never swapped.
- The `google/*` route of OpenCode (see section 5) is dropped from what a start offers, refused when a
  profile or a pick names it, and refused when it is the provider's declared default.
- OpenCode Go models say "quota unknown here (Go models share one allowance, see
  opencode.ai/console/go)"; free `opencode/*` models say "public or synthetic material only".
- When a run meets the limit, the autopilot's hold says that Paseo's usage report has no OpenCode and
  where the windows are (the Console). With no reset time known it waits a bounded, growing backoff and
  starts the **same** task on the **same** profile again; it never changes the model and cannot touch
  "Use balance".

## 3. Profiles to create (Paseo has no CLI for it: create them in its profile settings)

The ids are the ones `opencode models` lists on this Mac today (checked 2026-12-19). Paseo's own
spelling of them is read only after the provider is on (`paseo provider models opencode`); fix a
profile to that spelling if it differs. Mode: Build. Effort: whatever Paseo lists for the model; where
none, the line says so. Every row is a hypothesis to test, not a ranking, and none raises trust by itself.

| Profile | provider / model | For | Why this candidate |
|---|---|---|---|
| `go-flash` | `opencode` / `opencode-go/glm-5.3-flash` | localization, small edits, tests with a clear check | the cheapest Go candidate asked for; a clear check makes a wrong result visible |
| `go-glm` | `opencode` / `opencode-go/glm-5.3` | ordinary local bug fixes | the same family one step up |
| `go-qwen` | `opencode` / `opencode-go/qwen3.8-max` | the same category, as the alternative | a different vendor on the same tasks, to compare |
| wave 2, after the baseline: `go-kimi` | `opencode-go/kimi-k3` | harder analysis | asked for as the second wave |
| wave 2: `go-deepseek` | `opencode-go/deepseek-v4-pro` | harder analysis | the same |

The rest of the catalogue (MiniMax M3, GPT-5.6 Luna, Grok, free models …) stays for hand experiments
with an explicit pick. Do not read one model's result as a policy for all of Go.

Claude needs no profile: the policy covers it. Sonnet 5.5 is the control in every comparison.

## 4. LM Studio (local), a separate experiment

OpenCode lists two LM Studio models on this Mac: `lmstudio/gemma-4-26b-a4b-it-qat-mlx` and
`lmstudio/qwen/qwen4-35b-a3b`. **Qwen3-Coder 30B MLX 4-bit is not among them: unavailable here.**
LM Studio is in use by the Laconote 11-18 measurement, so nothing local was loaded, listed through
inference or started. Start only after that task is confirmed finished and `opencode models` (or
`paseo provider models opencode`) shows the model; then one narrow task at a time, never next to
another local inference.

## 5. Google, and the one route this pilot does not use

- On this Mac `google/*` appeared in OpenCode because `GEMINI_API_KEY` is exported in `~/.zshrc`
  (`opencode auth list` read it as an environment credential). That is the paid Gemini API, not the
  Google AI Pro subscription. It is excluded from profiles and from the smoke, and the code refuses it.
- **Isolating OpenCode's service from the key without touching `~/.zshrc`.** Done today: the shared
  service was restarted with `env -u GEMINI_API_KEY opencode service restart`; afterwards no `google/*`
  model and no environment credential are offered. The Paseo daemon's own environment has no such key
  either (checked by counting matches only; no value was read or printed). What can bring it back is a
  shell that starts `opencode` and so (re)starts the service. To close that, add under the export in
  `~/.zshrc` (your edit, not made here): `opencode() { env -u GEMINI_API_KEY command opencode "$@"; }`.
  Verify after every restart or reboot, with nothing secret in the output:
  `node scripts/opencode-preflight.ts` (exits 1 when a credential comes from the environment or any
  `google/*` model is offered).
- **Google AI Pro is judged apart.** Google's FAQ (https://antigravity.google/docs/faq/) forbids using
  Antigravity credentials or OAuth tokens inside third-party tools, and a raw model proxy for another
  agent loop; it permits driving the unmodified harness through `agy -p`, `agy acp`, or as a tool or
  subagent. OpenCode's own Google sign-in is for Ultra only, not Pro. So Pro is not reachable through
  OpenCode. The supported route is Paseo's own `antigravity` provider (`agy acp`), which uses the
  Antigravity plan's quota. `agy` is **not installed** on this Mac (`paseo provider diagnostic
  antigravity`), so this is not evaluated further; the Pro plan's AI credit overage switch should be
  off before any such trial. Whether Pro's data may be used for training is not found on the pages read.
- No Antigravity OAuth token is used as raw inference through OpenCode, and none is read here.

## 6. Quotas, data and what is not known

- OpenCode Go (docs: https://opencode.ai/docs/console/go and /docs/go): $10 a month; a five-hour
  window (20% of the month), a weekly window (50%, resets Monday 00:00 UTC) and the monthly one, **shared
  by every Go model**. "Use balance" can fall back to pay-as-you-go: it must be off for the pilot, and
  that setting is read only in the Console (https://opencode.ai/console/go), not here: **not verified**.
- A usage endpoint exists (`GET https://opencode.ai/inference/go/v1/usage`, bearer key, with the three
  windows, percent and reset time). It needs the Go API key, which this plugin does not read and which
  is not taken from OpenCode's store. So quota and reset are shown as unknown, with the Console link. During
  the pilot, read the three meters in the Console before and after each run and write them in the table.
- Data: **not verified** where Go models run and how long prompts are kept. Free `opencode/*` models
  only for public or synthetic material. `ergoTech/paseo-dash` is public; `ergoTech/family_hub-android`
  is private, so a Go run on it needs your decision on the retention terms first.

## 7. Smoke test: state

**Not run.** Its conditions, in order:

1. Paseo's `opencode` provider on (today `Disabled`, `unavailable`). The single manual step: in the
   Paseo app, Settings → Providers → OpenCode, switch it on (the config key behind it is
   `agents.providers.opencode.enabled`, which the app writes). Nothing in `~/.paseo` is edited by hand.
2. `node scripts/opencode-preflight.ts` ends with `preflight: ok`, and `paseo provider models opencode`
   lists the profile models.
3. "Use balance" confirmed off in the Console; the Go meters noted.
4. The profiles of section 3 exist.

Then one cheap smoke: a throwaway task on `go-flash` in an isolated worktree, whose brief only
changes a string and runs one test. It checks that the start passes `opencode/opencode-go/glm-5.3-flash`,
that the chat, tool calls and progress show in Live, that stop and resume work, and that
`start_check` reads as in section 2. The result is written under this heading.

## 8. Comparison plan (after the smoke, not before)

Cases on a state **before** the fix, the same brief and the same tests for every model; the reference
diff stays out of the worktree until the run is over:

| Case | Repository (visibility) | Base → head | Brief from | Tests |
|---|---|---|---|---|
| A: archiving a workspace must not replace acceptance | `ergoTech/paseo-dash` PR #19 (public) | `5c5bbdd` → `87b1e0f` | the PR's title and description, no diff | `npm run typecheck` and `npm test` |
| B: passkey named with Google's word in every language | `ergoTech/family_hub-android` PR #80 (private) | `0523a97` → `6bee673` | the PR's description, no diff | the project's own unit and lint tasks (to be named from its CI before the run) |

Order: A on `go-glm`, `go-qwen` and the Sonnet 5.5 control; B on `go-flash`, `go-glm` and the control
(case B only after the retention decision in section 6). A third Go model only where the first two
differ in a way that needs it. Per run record: result against the reference (does it do the same
work), tests and typecheck, human fix-ups needed before it would merge, questions it asked (how
independent), wall time, tokens or Go meter movement, and any error, quota or auth failure. One run per
model and case is a signal, not a verdict: say that in the table.

## 9. Automatic distribution later

Only as an option, off by default, and only for a task class where a Go model matched the control on
several cases. It would be a second tier in `model-policy.ts` with its own reasons, never a silent
replacement of the Claude pick, never a fallback when a quota is out. Not built.

## 10. Summary of the first benchmark (2026-12-19) and what to do with it

One run per model and case, on closed tasks of public Paseo Dash (base `5c5bbdd`, same brief, no git
history of the solution, reference tests laid over the result afterwards), plus the owner's Pocket
Router string task. Raw numbers: the benchmark report in the chat of that day; the table is here.

| Case × model | Own tests | Reference tests | Time | Go meters (rolling / weekly / monthly) |
|---|---|---|---|---|
| PR #19 (behaviour removal) × GLM-5.3 | 887 tests, 0 failures | 25 of 29; the 4 failures are message wording the brief did not set; 29 of 29 with that suffix left out | 20 min | +36 / +14 / +7 (upper bound: another Go run overlapped) |
| PR #19 × Qwen3.8 Max | not finished | — | stopped by us at 170 s | +15 / +6 / +3 in those 3 min (no other Go run) |
| PR #21 (small fix) × GLM-5.3 Flash | 891 tests, 0 failures | 36 of 36 | 11 min | +8 / +3 / +1 |

**What we can take into work**

- GLM-5.3 Flash for small, clearly specified server fixes with tests, always with a review: it passed
  every reference test but spread over 12 files where the reference touched 7.
- GLM-5.3 for medium work where reading the code matters, knowing a run takes about 20 minutes and a
  visible share of the weekly allowance.
- Kimi K3.1 Pro as a candidate: it did the Pocket Router task in 18.5 min with 475 tests green, and
  stopped to ask when the instructions did not allow a way out. Two of its wording changes were
  rejected in review (see the next list), so it needs the review too. Not enough data for more.

**What we cannot take**

- Qwen3.8 Max as a default or for a long run: it burned the 5-hour window at about 5% a minute in
  this agent loop (an extrapolation from 3 minutes: a 20-minute run is more than the whole window).
  Only a short, single task after reading the meters.
- Any automatic routing to Go models: no cell has more than one run, and none was checked on a task
  where a model must stop and ask.
- The Pocket Router head-to-head of Kimi against Sonnet: both agents worked in one directory, so
  the diff is a mix and nothing can be attributed. Run such a comparison in one `git worktree` per
  agent, from the same base, builds one after another.
- Anything that needs "Use balance": the API does not show that switch, so the guard was the Go
  meters (start only below 60%, stop at 85%). Keep it off in the Console.

**Limits that surprised us (so we do not repeat the mistake)**

- All Go sessions of one account share the same five-hour window, so a second session's run changes
  the first one's numbers. Read the meters before and after, and never attribute a number to a model
  when another Go run overlapped it.
- Each window has its own `resetsAt` in the meters; read it instead of guessing when a window frees up.
- A model's cost per minute differs several times between models: measure on a short slice first.

**Haiku 5.5 medium on the task Sonnet 5.5 high did (Pocket Router strings, 2026-12-19)**

Same prompt, same base `518208a`, a clean copy with history only up to the base and no remote, no
branch with the solution. The reference is Sonnet's final result after the independent review.

- Result: 45 new `app_` resources and one reused (reference: 44), 22 Kotlin files, 23 files
  +97/−51 (reference 23 files +101/−53). 35 of the 45 texts are word for word the reference's, 6 differ
  in capitalisation or a few words, 4 differ in key name or wording of the NFC line.
- Checks (re-run by us without Gradle): the converter check and its tests pass, no `pr_` key with an iOS
  word is used in main except the deliberate `pr_iphone_and_ipad`, no new text matches the iOS words, the
  Kotlin diff changes only `R.string` lines. The agent reports `assembleDebug check` green with 475 unit
  tests. We re-ran `./gradlew --no-daemon assembleDebug check` later: it succeeded, with Gradle finding
  almost every task up to date (the agent's own build), and 0 failures in the 1348 test results on disk.
- Time: 14.5 min including a wait for a free Gradle slot. Sonnet high took about an hour, of which about
  50 min was waiting for the same slot, so the two times are not comparable.
- Judgment: it left `pr_iphone_and_ipad` alone and asked the owner about the three decisions, but it
  changed `pr_app_stores` to "App markets", the kind of meaning change the reviewer rejected in the
  other agents' version. Its closing line used an obscene word: tone must be checked in a report.
- Reading: for a mechanical, well specified swap Haiku medium comes close to Sonnet high; where a
  string's meaning has to be judged, a reviewer is still needed. One run, one task. The cost was not
  measured (see the token numbers in the next block).

**Haiku 5.5 on the two Paseo Dash cases of section 8 (2026-12-19), medium and high**

Cases A (PR #19) and B (PR #21), the same briefs and base `5c5bbdd`, the same checks as the Go runs
(own typecheck and suite, then the reference tests laid over the result). Haiku 5.5 through Paseo, mode
auto, one run per effort and case; the four ran at the same time, so the wall times are not exact.
The Go rows are from the table above. The reference diffs are A: 8 files +56/−113, B: 7 files +38/−16.

| Run | Own suite | Reference tests | Typecheck with reference tests | Patch | Wall |
|---|---|---|---|---|---|
| A × Haiku medium | 889 tests, 0 fail | 25 of 29 (29 of 29 without the message suffix) | ok | 9 files +84/−117 | 14.0 min |
| A × Haiku high | 889 tests, 0 fail | 25 of 29 (same 4) | **fails** | 11 files +89/−122 | 13.1 min |
| A × GLM-5.3 (Go) | 887 tests, 0 fail | 25 of 29 (same 4) | not recorded | 11 files +77/−131 | 20.2 min |
| B × Haiku medium | 893 tests, 0 fail | 36 of 36 | ok | 7 files +98/−22 | 13.8 min |
| B × Haiku high | 890 tests, 0 fail | 36 of 36 | ok | 7 files +95/−19 | 13.1 min |
| B × GLM-5.3 Flash (Go) | 891 tests, 0 fail | 36 of 36 | not recorded | 12 files +131/−25 | 11.3 min |

- Correctness is a tie: on A all three models fail the same 4 reference assertions, which wait for a
  message suffix the brief never gave; on B all pass. Nothing here shows Haiku better or worse than
  the Go models on correctness. Qwen3.8 Max never finished, so it has no row.
- Scope: Haiku medium stayed closest to the reference (A: its 8 files plus one extra test file; B: its
  files without the one-line comment change in `runs.ts`, plus a test helper). GLM-5.3 on A touched 11
  files (README, a comment in `shared/model.ts`, an unrelated test), Flash on B touched 12.
- Haiku high bought nothing: the same test result, on A it also added README and `shared/model.ts`
  and removed `archived` from the op type, so the reference test (which still passes it for older
  versions) no longer typechecks. Tokens, high against medium: A −17% total but +31% output, B +16%
  total and +23% output; wall time −6% and −5%.
- Time: Haiku medium was faster than GLM-5.3 on A (14.0 against 20.2 min) and slower than Flash on B
  (13.8 against 11.3 min).
- Tokens (from the Claude session logs, de-duplicated per message; peak context is the largest single
  request):

| Run | Calls | Total tokens | Cache read | Cache write | Output | Fresh input | Peak context |
|---|---|---|---|---|---|---|---|
| A × Haiku medium | 54 | 7.27 M | 97.2% | 2.2% | 0.58% | <0.01% | 173 K |
| A × Haiku high | 44 | 6.00 M | 96.2% | 2.8% | 0.92% | <0.01% | 183 K |
| B × Haiku medium | 37 | 4.06 M | 96.3% | 3.0% | 0.76% | <0.01% | 134 K |
| B × Haiku high | 36 | 4.70 M | 96.0% | 3.2% | 0.81% | <0.01% | 165 K |

  What is new is only the written and generated part: 202 K and 225 K tokens on A, 152 K and 190 K on B
  (fresh input, cache write and output). Go sessions, with OpenCode's own accounting, were 247 K
  input/output/reasoning with 20.5 M cache read (GLM-5.3, A) and 248 K with 8.1 M (Flash, B); the
  two counts are close but not identical in definition. The Sonnet sessions that wrote PR #19 and PR #21
  (a different brief, with commits, review and PR work) used 3.57 M and 8.27 M tokens in total, so Haiku
  is not cheaper in tokens by itself: 204% of Sonnet's on A and 49% on B. Account limit percentages
  were not measured: Paseo's usage report is off on this machine.
- Reading: on these two closed tasks Haiku medium matched the Go models on correctness, kept a tighter
  scope and was not slower, but it is one run per cell, and the Go side lacks the crossed cells
  (GLM-5.3 on B, Flash on A). "Better than Go" is not shown; "as good, and cleaner in scope" is.

**The month's decision and the next**

- This month the paid OpenCode Go allowance is used for the candidates above, under the guard.
- Next: the Claude side may need a cheaper tier. Haiku 5.5 is listed with efforts from `off` to
  `max` (default medium). The idea is a tier below "clear" in `server/runner/model-policy.ts` for
  tasks that need no thinking (a rename, a copy edit, a string swap with a test), with Sonnet staying
  the floor for anything the policy calls clear today. It is not built: first the test below, then
  a decision.

