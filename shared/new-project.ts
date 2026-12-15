import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Registering a new Paseo project from God Mode (`create_project`): a folder under the user's
 * Development directory, optionally cloned first, optionally listed in a plan space so `create_task`
 * can name it. The check is the read-back God Mode shows before the user says yes.
 */

/** The longest project name Paseo Dash passes on to Paseo. */
export const PROJECT_NAME_MAX = 80;

export const projectsCreateInput = z.object({
  path: z.string().trim().min(1).max(500).describe("Absolute folder under ~/Development"),
  clone_url: z.string().trim().min(1).max(500).optional().describe("Git URL to clone into path first"),
  name: z.string().trim().min(1).max(PROJECT_NAME_MAX).optional().describe("Default: the folder's name"),
  space: z.string().trim().min(1).optional().describe("Default: the only connected space"),
});

/** What the read-back of `create_project` says; `error` is set when the call would be refused. */
export const projectsCreateCheckRpc = defineRpc({
  name: "projects.create-check",
  input: projectsCreateInput,
  output: z.object({
    path: z.string(),
    name: z.string(),
    space: z.string(),
    clone: z.string(),
    error: z.string(),
  }),
});

export const projectsCreateRpc = defineRpc({
  name: "projects.create",
  input: projectsCreateInput,
  output: z.object({
    ok: z.boolean(),
    /** The Paseo project's id, empty while a clone is still running. */
    project_id: z.string(),
    /** The project's name in Paseo: what `start_chat` takes as project. */
    name: z.string(),
    path: z.string(),
    /** The key `create_task` takes as project; empty when no space lists it. */
    project: z.string(),
    space: z.string(),
    /** True when the folder was a Paseo project already: nothing was created. */
    existing: z.boolean(),
    cloned: z.boolean(),
    /** False while a clone goes on in the background (Paseo stops waiting at 30 s): call again with the same arguments. */
    done: z.boolean(),
    /** What was left undone or worth knowing, as a person reads it; empty when nothing. */
    note: z.string(),
    error: z.string(),
  }),
});
