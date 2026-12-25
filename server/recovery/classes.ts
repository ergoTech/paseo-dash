/**
 * The failures the recovery pilot may retry: only ones seen in Paseo agents' transcripts on the
 * owner's Mac (JOBBY-TZ86R, read 2026-12-24). Seen there too and never retried: an expired or
 * unrenewable login, and a subscription refused for payment. An overloaded provider (529) was not
 * seen, so it is not listed.
 */
export type FailureClass = "usage_limit" | "connection";

const CLASSES: [FailureClass, RegExp][] = [
  // "You've hit your 5-hour limit · resets 3:10am (Europe/Warsaw)", "… your weekly limit …"
  ["usage_limit", /you['’]ve hit your (?:5-hour|weekly) limit/i],
  // "API Error: Connection lost mid-response. …" and the two below.
  ["connection", /API Error: (?:Your computer went to sleep mid-response|Connection lost mid-response|Can['’]t reach the API server)/i],
];

export function failureClass(error: string | undefined): FailureClass | undefined {
  if (!error) return undefined;
  return CLASSES.find(([, pattern]) => pattern.test(error))?.[0];
}
