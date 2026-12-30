import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { runChat } from "./chats.ts";
import { GONE_EVIDENCE } from "./gone.ts";
import { EXTENT_MAX } from "./list-view.ts";

/**
 * What is going on across the plan: the main read, for the dashboard screen and for God Mode's
 * `overview` operation (docs/design/task-manager-v1/06-god-mode.md). `counts` has the totals; the
 * lists are short excerpts of them.
 */
export const overviewInput = z.object({
  space: z.string().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

/**
 * What waits for the user, most urgent kind first: an agent's permission request (`permission`), its
 * questions to the user (`question`: Claude's AskUserQuestion, Codex's request_user_input), a
 * failed agent (`failed`), a space's plan changes that cannot be pushed (`sync`: `task` is empty and
 * `title` is the space's name), an agent that finished its turn while the task is in progress
 * (`answer`, often a question), a run whose agent is stopped while it is and a sub-agent of it is
 * still open (`subagent`), with this Mac's switch on a hold whose agent is gone and whose step is the
 * user's (`gone`, «Agent gone»: the step comes from its evidence, `gone.evidence`), a run whose agent is stopped otherwise (`stopped`: its chat closed,
 * archived or gone, also a run this Mac holds but has no record of), a tracked checkout on the trunk with no agent at work (`checkout`: its agent's
 * end is the normal one, not a failure, yet only a person moves the task on), and work to decide on:
 * a PR/MR `closed` without a merge, `merged` without the task done (`qa` instead when its agent is gone
 * and only a recorded QA card's run is left), `accept` for a task in review with no PR/MR. A task in review whose PR/MR is open waits for its merge on the forge and is listed under
 * `review` instead. A task whose PR/MRs, in whatever repositories, are part merged and part still open
 * is `partial`, with each as a link, unless its agent is at work or waits on its own question. In a project this machine reconciles (server/reconcile) the open PR/MRs are also one
 * `merge` list, in the order to merge them, each with its own blockers, and every other card the rule
 * left open is a `reconcile` group, cards that wait for the same thing together, each with the links to
 * what the decision rests on.
 *
 * Only what the user does is in `needs_you`. What QA, CI, a deploy or an agent does next is in
 * `queue`, with `who` is responsible (`ci`: a run that waits for its PR/MR's checks). A card is in one
 * of the two, once.
 */
export const NEEDS_KINDS = ["permission", "question", "failed", "sync", "answer", "subagent", "gone", "stopped", "checkout", "closed", "partial", "merged", "accept", "qa", "merge", "reconcile", "ci"] as const;
export type NeedsKind = (typeof NEEDS_KINDS)[number];

/** Who acts next on a queued card; the user's own are `needs_you`. */
export const QUEUE_ACTORS = ["QA", "CI", "deploy", "agent"] as const;
export type Actor = "owner" | (typeof QUEUE_ACTORS)[number];

/**
 * What a live run waits on (server/needs.ts waitState; 06-god-mode.md, Waiting states). Only
 * needs_user_question, approval, answer, blocked, failed, stopped, subagent_open (the run's agent is
 * stopped, a sub-agent of it is open), record_lost (this Mac lost the
 * record of its agent: not an ended run) and checkout wait for the user, and needs_you says what to
 * do; subagent_working, waiting_for_ci and waiting_for_review do not, nor do the rest.
 */
export const WAIT_STATES = [
  "launching",
  "working",
  "subagent_working",
  "waiting_for_ci",
  "waiting_for_review",
  "needs_user_question",
  "approval",
  "answer",
  "blocked",
  "failed",
  "stopped",
  "subagent_open",
  "record_lost",
  "checkout",
  "elsewhere",
] as const;
export type WaitState = (typeof WAIT_STATES)[number];

/** The states that wait for the user: the rest are at work or wait on CI, a review or a sub-agent. */
export const WAITS_FOR_USER: ReadonlySet<string> = new Set(["needs_user_question", "approval", "answer", "blocked", "failed", "stopped", "subagent_open", "record_lost", "checkout"]);

/**
 * A Working row's mark (the Live tab): `here` when it is a run of this Mac whose agent is not at work,
 * its record here or lost here, whatever host name the plan recorded: never drawn as another machine's.
 * Only `elsewhere`, a run this Mac has no record of under another name, is another machine's.
 */
export function workingMark(row: { activity: string; state: string }): { glyph: "failed" | "needs_you" | "elsewhere" | "working"; here: boolean } {
  if (row.activity === "failed") return { glyph: "failed", here: false };
  const here = row.activity === "stopped" && row.state !== "elsewhere";
  if (here || (row.activity === "waiting" && WAITS_FOR_USER.has(row.state))) return { glyph: "needs_you", here };
  return { glyph: row.state === "elsewhere" ? "elsewhere" : "working", here: false };
}

/** A live run's agent as the reads say it (overview.running, autopilot.read's runs). */
export const RUN_ACTIVITIES = ["launching", "working", "waiting", "failed", "stopped"] as const;

/** One card of a `merge` list or a `reconcile` group, with where its decision comes from. */
export const needCard = z.object({
  task: z.string(),
  title: z.string(),
  /** What is left on this card: its diagnosis, or for a PR/MR in the merge list its blockers in a line. */
  note: z.string(),
  /** Where the decision rests: "#41 merged", "space.yaml defaults.human_labels", "phone APK abc1234". */
  source: z.string(),
  /** The evidence: the card's PR/MRs, the build. Kept whole, however many cards share a group. */
  links: z.array(z.object({ label: z.string(), url: z.string() })),
  /** A merge list's place (1 merges first), whether it can merge now, and each blocker apart. */
  order: z.number().int().optional(),
  ready: z.boolean().optional(),
  blockers: z.array(z.string()).optional(),
  /** Other cards that name the same PR/MR of a merge list. */
  also: z.array(z.string()).optional(),
});

export const needItem = z.object({
  task: z.string(),
  title: z.string(),
  why: z.string(),
  chat_id: z.string(),
  kind: z.enum(NEEDS_KINDS),
  /** What can be done about it now, one line (server/needs.ts). */
  next: z.string(),
  space: z.string(),
  /** Since when it waits, ISO time, where known; else "". */
  since: z.string(),
  /** The cards behind a `merge` list or a `reconcile` group, or the one a live run's need rests on. */
  cards: z.array(needCard).optional(),
  /** For a run whose agent is stopped: what became of its chat, and its unarchived sub-agents. */
  chat: runChat.optional(),
  /**
   * A hold whose agent is gone (server/gone.ts): the evidence its step comes from, and whether this Mac
   * has the run's record (stopped here) or lost it.
   */
  gone: z.object({ evidence: z.enum(GONE_EVIDENCE), record: z.boolean() }).optional(),
});

/**
 * A hold its agent left behind (server/gone.ts `isAbandoned`): what tasks.release-many needs to release
 * it, and what a person should know before doing so.
 */
export const abandonedItem = needItem.extend({
  /** The hold's revision, as tasks.holds says it. */
  revision: z.string(),
  /** Work of the card is merged: it is not to be started again. */
  merged: z.boolean(),
  /** Acceptance lines not ticked. */
  open_lines: z.number().int(),
});

export const overviewOutput = z.object({
  needs_you: z.array(needItem),
  /** Runs whose chat is archived or gone and that ask nothing: apart from needs_you and its count. */
  abandoned: z.array(abandonedItem),
  /** What others do next, QA's first. */
  queue: z.array(needItem.extend({ by: z.enum(QUEUE_ACTORS), who: z.string() })),
  running: z.array(
    z.object({
      task: z.string(),
      title: z.string(),
      /**
       * `waiting` and `failed` are needs-you items, and so is `stopped`: this Mac's agent for the run
       * is not at work (closed, archived or gone, or none known here). Another machine's run reads `working`: only it knows.
       * With this Mac's agent-gone switch on (server/gone.ts), only `launching`, `working` and `waiting` are listed.
       */
      activity: z.enum(RUN_ACTIVITIES),
      /** What it waits on: an idle agent with a sub-agent at work or checks running does not wait for the user. */
      state: z.enum(WAIT_STATES),
      host: z.string(),
      chat_id: z.string(),
      /** When the run started, ISO time. */
      since: z.string(),
    }),
  ),
  /** Longest in review first. */
  review: z.array(z.object({ task: z.string(), title: z.string(), pr: z.string(), since: z.string() })),
  counts: z.object({
    needs_you: z.number().int(),
    abandoned: z.number().int(),
    /** The queue's totals; `ci` holds the deploys too. */
    qa: z.number().int(),
    ci: z.number().int(),
    agent: z.number().int(),
    running: z.number().int(),
    review: z.number().int(),
    inbox: z.number().int(),
    /** Unread task events (shared/events.ts) of this machine's runs. */
    events: z.number().int(),
  }),
  /** The newest task event id on this machine: a client that saw a lower one has new events. */
  events_latest: z.number().int(),
  milestones: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      due: z.string(),
      done: z.number().int(),
      total: z.number().int(),
      blocked: z.number().int(),
    }),
  ),
  spaces: z.array(
    z.object({
      key: z.string(),
      name: z.string(),
      synced: z.string(),
      conflicts: z.number().int(),
      problems: z.number().int(),
      /** How many `needs_you` items are this space's, whatever the excerpt shows. */
      needs_you: z.number().int(),
    }),
  ),
  /** Why the read could not answer (an unknown space name); empty when it did. */
  error: z.string(),
});

export type Overview = z.output<typeof overviewOutput>;

export const overviewRpc = defineRpc({
  name: "dashboard.overview",
  input: overviewInput,
  output: overviewOutput,
});

/** A list's extent a person asked for on the Live tab. */
const extent = z.number().int().min(1).max(EXTENT_MAX).optional();

export const liveExtents = z.object({ needs_you: extent, abandoned: extent, queue: extent, running: extent, review: extent });
export type LiveExtents = z.output<typeof liveExtents>;

/** How many of each list the Live tab shows before a person asks for more. */
export const LIVE_LIMIT = 200;

/**
 * The Live tab's read: the overview with lists a person may extend. Each answer is one read of the plan,
 * so an extended list repeats and loses nothing. Apart from `dashboard.overview`, whose contract God
 * Mode is shown, and not described to it.
 */
export const uiLiveRpc = defineRpc({
  name: "ui.live",
  input: z.object({ space: z.string().optional(), more: liveExtents.optional() }),
  output: overviewOutput,
});

/**
 * Called by the client when its sidebar item mounts. The server receives `paseo` only with a hook
 * event or an RPC; from phase 1 on, this handler is where it keeps that client so reconciliation can
 * start as soon as any client connects. In phase 0 it only answers the version.
 */
export const helloRpc = defineRpc({
  name: "dashboard.hello",
  input: z.object({}),
  output: z.object({ version: z.string() }),
});
