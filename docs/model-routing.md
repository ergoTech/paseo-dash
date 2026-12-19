# Model routing: who picks the model, and the OpenCode Go pilot

Status of 2026-12-19. What is checked is marked as such; what is a hypothesis or not yet checked says so.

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
