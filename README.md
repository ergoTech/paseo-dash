# Paseo Dash

Paseo Dash (PD for short; plugin id `dashboard`) is a [Paseo](https://paseo.sh) plugin that keeps the plan of your projects (releases, features that
span several repositories, tasks with acceptance checklists, and an inbox of drafts) as Markdown
files in a git repository, shows it as a metro map in Paseo, starts a task as an agent in its own
worktree, and follows it until its pull or merge request is merged. ChatGPT drives it through
[God Mode](https://github.com/devXpro/paseo-god-mode-plugin).

What the plugin does and what it needs on a machine is in [OVERVIEW.md](OVERVIEW.md), the page
Paseo shows for it. Changes by version are in [CHANGELOG.md](CHANGELOG.md). The design is in
[docs/design/task-manager-v1/](docs/design/task-manager-v1/README.md).

## Requirements

- Paseo 0.13.0 or newer on the daemon and in the app, with plugins enabled
  (Settings → Plugins → Enable plugins). Built and tested on macOS.
- `npm` and `node` on the daemon's `PATH`: installing from git runs
  `npm ci --omit=dev --ignore-scripts`, then `node scripts/edition.mjs release`.
- `git` that reaches the plan repository and the code repositories without prompting (SSH keys
  or a credential helper).
- `gh` logged in for GitHub; `glab` logged in for each GitLab host you use.
- Optional: God Mode 0.10.0 or newer, for ChatGPT.

## Install

```sh
paseo plugin add git:ergoTech/paseo-dash
paseo plugin ls             # dashboard: running, no ERROR
paseo plugin logs dashboard
```

`git:owner/repo` is the GitHub shorthand from `paseo plugin add --help`; Paseo 0.13 expands it to
`https://github.com/ergoTech/paseo-dash.git`. The full Git URL works as the source too.

Update to a later release:

```sh
paseo plugin update dashboard --ref <tag>
```

Keep one installation of the plugin per daemon. A development install under another id (for
example `dashboard-dev`) shares the plan clones and the journal; the second installation finds the
owner lock and stays read-only. Remove it with `paseo plugin remove dashboard-dev` (a local source
directory is left in place).

## Connect a plan

Everything below is in Paseo: the **Paseo Dash** row in the sidebar and **Settings → Paseo Dash**.

### Start your own plan

With no plan connected, Paseo Dash asks for one:

1. **Name** and **Key**: the key is 2 to 6 capital letters and prefixes every task id
   (`ME-7K3QX`).
2. **Create on GitHub…** creates a private repository with your `gh` login, writes the plan into
   it, and adds the topic `paseo-dashboard-plan`, so people you invite find it. Or paste the clone
   URL of an existing repository under **Or connect one that exists**: an empty repository, or one
   with only a README, becomes a new plan with the name and key above.
3. On the **Projects** tab, add the Paseo projects whose tasks you plan. Each becomes a line on the
   map.

Only a repository created here gets the topic. To let invited people find a plan you connected
instead, add the topic `paseo-dashboard-plan` to it yourself: on GitHub
`gh repo edit <owner/name> --add-topic paseo-dashboard-plan`, on GitLab the project's
Settings → General → Topics.

### Join a shared plan

1. The owner invites you: **People & labels → Share this space → Invite…**, or the repository's
   settings on GitHub or GitLab. You need push access: every plan change and every start is a push
   to the plan repository's default branch.
2. Accept the invitation on GitHub or GitLab.
3. **Settings → Paseo Dash → Plan repositories you can join** lists the repositories with the topic
   `paseo-dashboard-plan` that your `gh` and `glab` logins can read. Press **Connect** next to the
   plan. If it is not listed, press **Search again**, or paste its clone URL under **Connect a
   plan repository** and leave Key and Name empty.
4. On the **Projects** tab, under **On this Mac**, pick the Paseo project for each line you will
   work on, or clone the repository into a new directory. A task whose line is not mapped on this
   machine cannot start here.
5. On **People & labels**, check that your entry lists this machine's git email (**Add this Mac's
   email**), so the "mine" filter finds your tasks.

On a GitLab plan repository, the default branch must let Developers push, or every collaborator
needs the Maintainer role. Settings shows a "Setup:" line with the fix when it does not.

**Settings → Paseo Dash → Disconnect from this machine** removes a plan from this machine only; the
repository and everyone else's copy stay as they are.

## Working with it

1. **Inbox.** Drafts come from **New task** without a project, from ChatGPT (`add_to_inbox`), from **Import from
   Laconote…**, or from **Import from GitHub/GitLab…** (open issues of a project).
2. **Triage.** Give a draft its project, release and feature, edit the brief and the acceptance
   lines, then accept it (`todo`) or reject it.
3. **Start.** The start dialog shows the agent, its mode, the branch and what the task waits for.
   Starting claims the task in the plan repository, creates a worktree workspace and an agent with
   the brief. Another machine trying the same task is told who holds it.
4. **Follow.** The Live tab and the task screen show whether the agent works, waits for you or
   failed, its latest message, and the acceptance lines it ticked with `task_report`.
5. **Review.** When the pull or merge request is ready, the task moves to `review`. The task
   screen's **Result** block shows the changes, checks and review state; **Accept and mark done…**
   or **Send back to the agent** with a comment.
6. **Done.** Merged with its acceptance ticked, or merged and its workspace archived, the task is
   `done`, and its feature follows when all its tasks are done. `ROADMAP.md` in the plan repository
   is rendered again in each of the plugin's commits.

Every collaborator sees each change after their next sync (a fetch runs in the background;
**Sync now** in Settings forces one).

### Closing finished work by rule

Settings → Automatic closing, per project and per machine: **Off** (the default), **Report** (Live's
Needs you lists what is left and why, nothing is closed) or **Close**. Under Close a card goes to
`done` by itself, once, only when everything is verified: its own merged PR/MR, passing checks (a
project without CI is allowed explicitly), every acceptance line ticked, nothing pushed after the
merge, an unchanged scope, and no QA, manual step, open decision, dependency or live run left. The
card then carries an `auto_closed` record with the facts. A card you reopen is never closed again.
In such a project a run's own merge ends it only the same way under Close, and never by itself under
Report: you release the task. The design is in
`docs/design/task-manager-v1/03-model.md` (Automatic reconciliation, App delivery).

### Keeping one task manual

Create a task with **To Do only**, or switch **Manual only** on for it on its screen, and nothing
starts it on its own: not the autopilot, Start next, Start ready tasks, `start_tasks` or the managed
queue, on any machine that shares the plan. Start it yourself from its screen (or ask ChatGPT for
that one task), or switch Manual only off. A machine with an older Paseo Dash does not know the mark
and may still start it: update every machine that starts work.

### An open question waits for your answer

A brief that lists something under an **Open questions** heading or line (also **Відкриті питання** or
**Открытые вопросы**) is not started on its own: not by the autopilot, Start next, Start ready tasks,
`start_tasks`, the managed queue or a new task's start. Each says the question. Tick it (`- [x]`) or
remove it from the brief to let the task go; "none" does not count as a question, and a clarification
alone does not clear one. A start of that one task still goes and shows the question.

### Retrying an agent that failed on a transient error (pilot)

**Settings → Paseo Dash → Recovery of failed agents** is off until you change it, and is this Mac's own.
It covers only an agent whose turn failed on a usage limit (5-hour or weekly) or a lost connection.

- **Propose only** shows the retry and its time under the task's Health, and sends nothing.
- **Send "continue"** writes one message to the same chat, after the limit's reset or after 2, 10 and 30
  minutes for a lost connection. It never makes an agent, a workspace or a claim.
- A run gets at most 3 retries, none sent later than 6 hours after its failure. **Cancel automatic
  retries** on the task screen ends them; a message already on its way still arrives. After that the failed run is yours, as before.
- Nothing is sent when it is not certain which agent the start made, when the agent or a sub-agent of it
  works or asks something, when someone wrote to the chat after the failure, when the task is paused,
  left to a person, changed or no longer held by this run, or when the plan or Paseo cannot be read.
- Sending needs a Paseo that takes a queued message. An older one refuses it, and the run is yours.
- Turned off, nothing is sent or shown, and everything else works as without it.

### Analysis-only tasks and the start preview

To have an agent look into a task without implementing it, pick **Analysis only** in the start
dialog, or write `intent: analysis` in the task's file. The agent is asked for findings; its prompt
asks for no commit and no PR/MR, and the space's own start template is not used. This changes the
instructions, not the agent's permissions.

**Preview what the agent gets** in the same dialog shows the first message and where each setting
comes from. Warnings above it name unknown template placeholders, a `human_labels` rule that is
ignored and setup that is not available.

### Work that only a person can do

Some tasks are not for an agent: signing a contract, a decision only the owner makes. To keep them
out of automatic starts, name the labels that mark them in the plan repository's `space.yaml`:

```yaml
defaults:
  human_labels: [manual, needs-owner]
```

Commit and push it; every machine picks it up with its next sync. Names match in any case. Without
this setting (the default) labels change nothing about starting; a value that is not a list of labels
counts as no setting.

With it, a todo task carrying such a label:

- is passed over by **Start next**, **Start ready tasks**, the autopilot and `start_tasks`, each of
  which names the task and the label; turning the autopilot on for that one task is refused;
- reads as `needs_owner` in `start_plan` and `start_check`, with the reason and `needs: human_label`;
- can still be started by itself: from its own screen, or with `start_task`. The dialog and the
  read-back say the label, and so does the answer of a start without a read-back. A run already
  under way is left alone.

## ChatGPT through God Mode

God Mode reads the plugin's `meta.describe` and offers its operations to ChatGPT as Paseo Dash
(plugin id `dashboard`). Its description tells ChatGPT that «PD» means Paseo Dash, so «в PD заведи
таску» or «подивись PD» go to this plugin; `PD` is also an alias God Mode matches the plugin by.
It offers reads such as `overview`, `tasks`, `task`, `roadmap` and `inbox`, and actions such as
`add_to_inbox`, `create_task`, `update_task`, `start_task` and `release_task`. `start_task` and
`release_task` ask for confirmation with a read-back; plan edits do not. **Start tasks without
asking** (Settings, per machine) lets `start_task` run at once. `events` reads what this
Mac's task agents did meanwhile (finished, failed, waiting for you) and `mark_events_read` marks
them told; ChatGPT gets them when asked, since God Mode cannot reach a chat unasked. The contract
is in [06-god-mode.md](docs/design/task-manager-v1/06-god-mode.md).

### Asking for advice on one task (consult pilot)

For one hard local task you can ask ChatGPT to start it with `consult: manual`: «запусти TST-1 з
консультацією». It is off unless asked, and only `start_check` and `start_task` take it.

- **What it does.** The start is pinned to Claude Sonnet 5.6 at medium (the task's pick) or high (your
  own pick or a profile's). Anything else (another model or provider, a pick Paseo's list does not confirm, an effort
  that is not medium or high, a task the policy sends to Opus) stops it before anything is created,
  and no other model is used instead. `start_check` reads it back (`consult`, and its first sentence
  in `issue`); `start_task` reads Paseo's lists again, uncached, and decides again.
- **How the agent consults.** Its prompt gets a «Consult (manual)» section: at a concrete blocker it
  writes Problem, Evidence, Attempts, Options, Question, reports itself blocked, ends its turn and
  waits. Paseo Dash sends it nothing afterwards, starts no other agent or model, and resumes nothing.
  **You continue by answering in the same chat** (the task's `chat_id`).
- **`native` is unavailable.** Claude Code's own advisor (`/advisor`, `advisorModel`, `--advisor`)
  changes `~/.claude/settings.json` and is blocked for God Mode on this Mac, Paseo's agent creation
  has no advisor setting, and the Messages API advisor tool needs an API client and billing that
  Paseo Dash does not have. `consult: native` is refused with this reason.
- **What the report says.** `tasks.start` returns `consult`: what was pinned. The task's run settings
  line compares it with what Paseo reports of the agent (provider, model, effort), and says «not
  reported» for what Paseo does not report. Cost is not reported by Paseo per run: it is unknown, not zero.
- **Roll back.** Ask without `consult`: starts are as they were. To remove the feature, revert its
  pull request; it changes nothing in `~/.paseo`, Claude Code's settings or any profile. A started
  pilot run is an ordinary run: `release_task` stops it.

Where each model rule lives, and the measurements behind the model choice (the OpenCode Go trial that was
dropped, and Haiku 5.5 on closed tasks), are in [docs/model-routing.md](docs/model-routing.md).

ChatGPT is told to file project work, asked by voice too, as a task with a short brief and concrete
acceptance lines unless you ask for a chat. A profile you name goes with the task; otherwise the
task's or the space's profile applies, else this Mac's model pick or defaults. A separate chat gets no
pick: the description asks ChatGPT to choose Claude's model and effort by the same tiers, which is
guidance it may not follow
([Tasks and chats from voice](docs/design/task-manager-v1/06-god-mode.md#tasks-and-chats-from-voice)).

## Development

```sh
npm install
npm run typecheck
npm test
```

A working copy runs in the daemon under its own id:
`paseo plugin add <absolute path> --id dashboard-dev`, then `paseo plugin reload dashboard-dev`
after edits. `npm install` marks a working copy as the development edition
(`shared/edition.generated.ts`, written by `scripts/edition.mjs`; not in git): it calls itself
**Paseo Dash Dev** in its sidebar row, screens and settings and to ChatGPT, and does not answer to
«PD», which stays with the installed plugin. Paseo's own plugin list still shows the manifest's
name, Paseo Dash, for both; the id (`dashboard-dev`) tells them apart there. An install from git
writes the release edition in its last `build` command. Disable or remove the `dashboard` installation meanwhile, or whichever of the two starts
second stays read-only (see Install). The working rules for this repository (review gate, branches, checks on the live
daemon) are in [AGENTS.md](AGENTS.md). `node fixtures/large-plan.ts` generates a plan of 500 tasks
for checking the screens by hand. `npm run sizes` prints what ChatGPT's reads weigh on that plan against
`origin/master`, for a PR; `npm test` fails when one goes over `fixtures/response-budget.ts`.

## License

MIT, see [LICENSE](LICENSE).
