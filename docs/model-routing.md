# Model routing: where it lives, what the OpenCode Go trial found, and Haiku

Status of 2026-12-24. The OpenCode Go trial is over and OpenCode was removed from Paseo Dash, on the
owner's own order (2026-12-24, PR #26): Haiku 5.5 came out at least as good, so the working models are
Haiku and Sonnet, with Opus 5.6 for heavy or research tasks. Nothing in this repository routes to OpenCode
any more. The trial is written down here so it is not repeated by mistake. What was measured is marked as
such; what is a hypothesis says so. Every comparison below is one run per model and case: a signal, not a
verdict.

## 1. Where each rule lives

| Rule | Lives in | Notes |
|---|---|---|
| Claude pick per task: clear → Sonnet medium; localized (more lines or a longer brief, nothing risky) → Sonnet medium (the owner's decision of 2026-12-27, before that high); complex → Opus high: no acceptance lines, an open question in the brief, many acceptance lines, or a risky word in the title or labels (architecture, more than one repository, migration, security, **authentication**, research, audit, rewrite, concurrency) | `server/runner/model-policy.ts` (the code wins over any table, including the model versions) | The authentication words (`authenticat`, `oauth`, `автентифікац…`) are the owner's rule of 2026-12-19; authorization and passkeys are not matched, so a passkey localization stays Sonnet medium. |
| A choice a person confirms | the start confirmation (model, effort, profile) | beats everything below. Its model chips are the policy's models, Haiku 5.5 (`OFFERED_MODELS` in `model-policy.ts`: offered for a choice, never picked by the policy; shown only where Paseo lists it), the provider's default and the chosen one |
| A task's or space's profile | Paseo's agent profiles (`agentProfiles`), named in the task's `agent_profile` or the space's `defaults.agent_profile` | a profile names provider, model, effort and mode, and the start passes them as they are |
| Opus advice at one decision | `consult: manual` on a Sonnet start (README, "Asking for advice on one task") | the agent writes Problem / Evidence / Attempts / Options / Question and waits |

A profile always beats the Claude pick: the pick applies only where no profile applies and this Mac's
first provider is Claude.

What the start gained with the OpenCode work (the one change that stayed): a profile on a provider that is
off or unavailable is refused with the reason and the way to fix it (Paseo's Settings → Providers).
Nothing starts and no other provider or model is used instead. Before, such a start read as fine and
failed later. If Paseo lists no providers at all, nothing is judged and the start goes on as before.
How a start reads and passes the model and the effort is otherwise unchanged and is described by
`server/runner/profiles.ts`, not by this document.

## 2. The OpenCode Go trial (2026-12-19/20), and why it ended

OpenCode v2 was run through Paseo's own `opencode` provider and, for the measurements, directly with
`opencode run`, in fresh copies of the repository without the history of the solution and with the
reference tests laid over the result afterwards. Only `opencode-go/*` models were used.

| Case × model | Own suite | Reference tests | Time | Go meters (rolling / weekly / monthly) |
|---|---|---|---|---|
| A (PR #19, behaviour removal) × GLM-5.3 | 887, 0 fail | 25 of 29 | 20.2 min | +36 / +14 / +7 (upper bound: another Go run overlapped) |
| A × Qwen3.8 Max | not finished | — | stopped by us at 170 s | +15 / +6 / +3 in those 3 min (no other Go run) |
| A × GLM-5.3 Flash | 888, 0 fail | 25 of 29 | 15.9 min | +3 / +1 / +1 |
| B (PR #21, small fix) × GLM-5.3 Flash | 891, 0 fail | 36 of 36 | 11.3 min | +8 / +3 / +1 |
| B × GLM-5.3 | 891, 0 fail | 36 of 36 | 16.0 min | +14 / +6 / +3 |

On A every run, Go or Claude, fails the same 4 reference assertions: they wait for a message suffix the
brief never gave; without it all pass 29 of 29. Section 3 has the Haiku rows and the detail.

**What the trial showed**

- The Go models reached the same correctness as Haiku 5.5 on the same cases, but spread over more
  files (GLM-5.3 and Flash touched 12 on case B, where the reference touched 7) and, for GLM-5.3,
  took longer on A (20.2 against 14.0 min for Haiku medium).
- Qwen3.8 Max burned the five-hour window at about 5% a minute in this agent loop (an extrapolation from
  3 minutes: a 20-minute run is more than the whole window). Not usable for a long run.
- Kimi K3.1 Pro, in the owner's string task in a private Android app: 18.5 min and 475 tests green, and it stopped to
  ask when the instructions left no way out; two of its wording changes were rejected in review. That
  comparison with Sonnet was not isolated (both agents worked in one directory), so nothing is
  attributed from it.
- All Go sessions of one account share the same windows, so a second session's run changes the first
  one's numbers: never attribute a meter delta to a model when another Go run overlapped it. Each window
  has its own `resetsAt` in `opencode api experimental.usage.limits`. The meters can be read through
  OpenCode itself, without any key; "Use balance" is not shown by that API, so the guard was to start
  only below 60% on every window and stop at 85%.
- The decision: Haiku 5.5 on the owner's Claude account matched the Go models on correctness, stayed
  closer to the reference's scope and cost about $0.3 to $0.5 per task at API prices, without a second
  shared quota to read. So OpenCode is not worth carrying in the product.

**Facts worth keeping if anyone looks at OpenCode again**

- OpenCode listed `google/*` models on this Mac because a Gemini API key was exported in the shell
  profile (the paid Gemini API, not a Google AI Pro subscription); it was removed from OpenCode's service by
  restarting it with `env -u GEMINI_API_KEY opencode service restart`. Google's FAQ
  (https://antigravity.google/docs/faq/) forbids Antigravity credentials in third-party tools, and
  OpenCode's own Google sign-in is for Ultra only, so Pro is not reachable through OpenCode; Paseo's own
  `antigravity` provider (`agy acp`) is the supported route (`agy` was not installed here).
- OpenCode Go, as its documentation says (read, not measured here): $10 a month, a five-hour window
  (20% of the month), a weekly one (50%, Monday 00:00 UTC) and the monthly one, shared by all Go models; "Use balance" pays only past the limits and is
  switched only in https://opencode.ai/console/go.
- Where Go models run and how long prompts are kept was not verified; a private repository was never
  given to a Go model.
- LM Studio (Qwen3-Coder 30B MLX, Gemma 4 26B A4B) was not measured: the machine's local inference was
  in use by another task and Qwen3-Coder was not in the catalogue.

**What was removed from the code**

The routing of OpenCode through the profiles: the refusal of OpenCode's `google/*` route, the Go
quota hints in `start_check` and in the limit hold, and `scripts/opencode-preflight.ts`. What stayed is
provider-agnostic: the refusal of a profile on a provider that is off (section 1) and the authentication
rule of the Claude pick.

## 3. Haiku 5.5

### 3.1 Haiku 5.5 medium on the task Sonnet 5.5 high did (strings of a private Android app, 2026-12-19)

Same prompt, the same base commit, a clean copy with history only up to the base and no remote, no
branch with the solution. The reference is Sonnet's final result after the independent review.

- Result: 45 new string resources and one reused (reference: 44), 22 Kotlin files, 23 files
  +97/−51 (reference 23 files +101/−53). 35 of the 45 texts are word for word the reference's, 6 differ
  in capitalisation or a few words, 4 differ in key name or in wording.
- Checks (re-run by us without Gradle): the project's own resource converter check and its tests pass,
  the checks of the task's acceptance lines hold, the code diff changes only resource references. The agent reports `assembleDebug check` green with 475 unit
  tests. We re-ran `./gradlew --no-daemon assembleDebug check` later: it succeeded, with Gradle finding
  almost every task up to date (the agent's own build), and 0 failures in the 1348 test results on disk.
- Time: 14.5 min including a wait for a free Gradle slot. Sonnet high took about an hour, of which about
  50 min was waiting for the same slot, so the two times are not comparable.
- Judgment: it left that resource alone and asked the owner about the three decisions, but it changed
  one text naming the app stores to "App markets", the kind of meaning change the reviewer rejected in the
  other agents' version. Its closing line used an obscene word: tone must be checked in a report.
- Reading: for a mechanical, well specified swap Haiku medium comes close to Sonnet high; where a
  string's meaning has to be judged, a reviewer is still needed. One run, one task. The cost was not
  measured (see 3.2 for tokens and API-equivalent prices).

### 3.2 The two Paseo Dash cases on Haiku 5.5 (medium, high, xhigh), next to the Go models (2026-12-19/20)

Cases A (PR #19) and B (PR #21), the same briefs and base `5c5bbdd`, the same checks for every run
(own typecheck and suite, then the reference tests laid over the result). Haiku 5.5 runs through Paseo,
mode auto, one run per effort and case, on the owner's Claude account; the Go runs were GLM-5.3 on B and
Flash on A, one after the other, so that every case now has a Go model and Haiku. The reference diffs
are A: 8 files +56/−113, B: 7 files +38/−16. One run per cell is a signal, not a verdict.

| Run | Own suite | Reference tests | Typecheck with them | Patch | Wall |
|---|---|---|---|---|---|
| A × Haiku medium | 889, 0 fail | 25 of 29 | ok | 9 files +84/−117 | 14.0 min |
| A × Haiku high | 889, 0 fail | 25 of 29 | fails | 11 files +89/−122 | 13.1 min |
| A × Haiku xhigh | 889, 0 fail | 25 of 29 | fails | 10 files +106/−125 | 14.1 min |
| A × GLM-5.3 (Go) | 887, 0 fail | 25 of 29 | not recorded | 11 files +77/−131 | 20.2 min |
| A × GLM-5.3 Flash (Go) | 888, 0 fail | 25 of 29 | fails | 9 files +73/−117 | 15.9 min |
| B × Haiku medium | 893, 0 fail | 36 of 36 | ok | 7 files +98/−22 | 13.8 min |
| B × Haiku high | 890, 0 fail | 36 of 36 | ok | 7 files +95/−19 | 13.1 min |
| B × Haiku xhigh | 891, 0 fail | 36 of 36 | ok | 11 files +104/−38 | 16.3 min |
| B × GLM-5.3 (Go) | 891, 0 fail | 36 of 36 | ok | 12 files +151/−40 | 16.0 min |
| B × GLM-5.3 Flash (Go) | 891, 0 fail | 36 of 36 | not recorded | 12 files +131/−25 | 11.3 min |

- Correctness is a tie across all ten runs. On A every run fails the same 4 reference assertions and
  writes the same message ("...; mark the task done when the work is complete"), because the reference
  changed that wording and the brief never gave it; with the suffix left out all of them pass 29 of 29.
  So case A cannot tell the models apart. On B every run passes 36 of 36.
- "Typecheck with the reference tests fails" means the model removed `archived` from the op type, while
  the reference test still passes it (older versions send it). Haiku medium kept it; high, xhigh and
  Flash did not.
- Scope: Haiku medium and high on B touched 7 files, six of them the reference's plus a test helper;
  Haiku xhigh 11, both Go models 12 (CHANGELOG, extra tests, docs). On A Haiku medium and Flash touched 9.
- More effort bought nothing: high and xhigh give the same test result as medium, and xhigh widens the
  patch on B and costs two to three and a half times the tokens (next table). Medium is the setting to use.
- Go meters (rolling / weekly / monthly, upper bound: other Go sessions can overlap): GLM-5.3 on B
  +14 / +6 / +3, Flash on A +3 / +1 / +1. On the same case B, Flash spent +8 of the rolling window
  against GLM-5.3's +14 for the same result; on A no ratio is given, because GLM-5.3's figure is an upper
  bound.

Tokens, from the Claude session logs (de-duplicated per message). "New text" is fresh input, cache
write and output; the rest is cache read. Peak context is the largest single request. The price is the
same tokens at API prices (https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-20:
Haiku 5.5 $0.10 input, $0.125 cache write 5 min, $0.01 cache read, $0.50 output per million tokens for a
prompt up to 100,000 tokens, and $0.50 / $0.625 / $0.05 / $2.50 above it, priced per request; Sonnet 5.5
$2 / $2.50 / $0.10 / $10). A subscription is not billed per token, so this is a yardstick, not an invoice.

| Run | Calls | Total | Cache read | Cache write | Output | New text | Peak context | Calls over 100 K | API-equivalent |
|---|---|---|---|---|---|---|---|---|---|
| A × Haiku medium | 54 | 7.27 M | 97.2% | 2.2% | 0.58% | 202 K | 173 K | 42 | $0.50 |
| A × Haiku high | 44 | 6.00 M | 96.2% | 2.8% | 0.92% | 225 K | 183 K | 34 | $0.49 |
| A × Haiku xhigh | 75 | 14.90 M | 97.6% | 1.7% | 0.73% | 356 K | 261 K | 70 | $1.15 |
| B × Haiku medium | 37 | 4.06 M | 96.3% | 3.0% | 0.76% | 152 K | 134 K | 26 | $0.28 |
| B × Haiku high | 36 | 4.70 M | 96.0% | 3.2% | 0.81% | 190 K | 165 K | 28 | $0.38 |
| B × Haiku xhigh | 71 | 13.74 M | 97.5% | 1.8% | 0.74% | 350 K | 262 K | 65 | $1.07 |

- The six Haiku runs of this block used 50.7 M tokens, about $3.87 at API prices; the earlier
  string task (medium) 3.1 M tokens, about $0.32. Most Haiku requests cross 100 K tokens of prompt and so
  pay the higher tier, which is part of why xhigh costs 2.3 to 3.8 times medium.
- Go sessions (OpenCode's accounting: input, output and reasoning; cache read): GLM-5.3 on A 247 K and
  20.5 M, on B 253 K and 19.6 M; Flash on B 248 K and 8.1 M, on A 373 K and 9.8 M. Cost to the account:
  none beyond the prepaid allowance, which is the meter above.
- The Sonnet sessions that wrote PR #19 and PR #21 (a different brief, with commits and review, so not
  a pair) used 3.57 M tokens / about $1.04 on A and 8.27 M / about $3.62 on B (that session also used
  Opus). Haiku medium on A is 204% of Sonnet's tokens but 48% of its API-equivalent price.
- What was not measured: the share of the owner's Claude subscription limits. Paseo's usage report is off
  on this machine and the subscription's own meter is not exposed to us, so the dollar figures are only
  the API-price equivalent. To measure it: read the meter (`/usage` in Claude Code) before and after a
  run with no other Claude session working, or turn the Paseo usage report on.
- Reading: on these two closed tasks Haiku medium matched both Go models on correctness, stayed closest
  to the reference's scope and cost about $0.3 to $0.5 at API prices; high and xhigh add cost, not
  quality. "Better than Go" is not shown (it is a tie on correctness); "as good, cleaner and cheap on
  Claude" is.

## 4. Which model for which task (owner's direction, 2026-12-24)

The direction: Haiku 5.5 and Sonnet for ordinary tasks, Opus 5.6 for heavy or research tasks (architecture,
research, audit, security, authentication, several repositories, migration: what the policy already calls
complex). Haiku at medium effort is for tasks that need no thinking (a rename, a copy edit, a string swap
with a test), Sonnet for the rest. **Built (2026-12-24):** Haiku 5.5 is a model chip in the start
confirmation beside Sonnet and Opus, so a person can pick it. **Not built:** `server/runner/model-policy.ts`
still picks Sonnet for "clear" and "localized" work and Opus for "complex" and never picks Haiku; a Haiku
tier below "clear" would be a further change, and the code wins over this text. What the measurements
support and do not:

- Support: on two closed server tasks and one mechanical string task Haiku medium matched the other models
  on tests, and high and xhigh added cost, not quality.
- Do not support: any task where the meaning of a text or the wording of a message has to be judged
  (it changed one string's meaning and put a slogan in code that was only meant to be proposed), or
  anything without a check that fails when the work is wrong. Such a start keeps a reviewer.
- Haiku 5.5 is priced per request by prompt length, and most of its requests here crossed 100 K tokens,
  so a long session costs more than its token count suggests; keep briefs short and the effort at medium.
- The share of the owner's subscription limits was not measured (Paseo's usage report is off): read the
  meter before and after a run with no other Claude session working before relying on any saving.
- Before the tier is trusted: more cases than three, one of them where the model must stop and ask, and a
  decision on who reviews the result.

## 5. How the measurements were made (to repeat them)

- One fresh copy of the base tree per run, with one commit and no remote, so the solution is not in the
  history; the same brief and the same preamble; no network or `gh` for the agent; no commits. The
  reference diff and its tests are kept out until the run is over, then the reference tests are laid over
  the result and the typecheck is run again with them.
- Run the evaluations one after another: four parallel suites made `server/changes-poll.test.ts` hang
  once (not investigated), the same files passed on a rerun.
- Tokens come from the Claude session logs (`~/.claude/projects/<working directory>/*.jsonl`),
  de-duplicated per message id; prices from https://platform.claude.com/docs/en/about-claude/pricing.
- Never stop a process by a name pattern: stop only the process group the run started. Other sessions
  use the same tools.
- The scripts were throwaway and are not kept in this repository.
