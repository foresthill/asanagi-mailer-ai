import type { Email } from "@/lib/types";

/**
 * Which mail the morning sweep (朝の一凪) looks at. Shared by the dialog, the
 * auto-open check and the API route so the three can never disagree.
 *
 * Older mail is out of scope on purpose: it would be re-presented as "keep"
 * every morning and cost AI calls. Clear it from the inbox with 選択 instead.
 */
export const SWEEP_WINDOW_HOURS = 36; // ≒「昨日〜今日」

/**
 * What the dialog sends per mail (list fields only — never the body). `date` is
 * required: the dialog once omitted it, the route read every date as invalid,
 * and the window silently let the whole inbox through.
 */
export type SweepCandidate = Pick<
  Email,
  "id" | "from" | "subject" | "snippet" | "date"
>;

/** True when the mail is recent enough to sweep. An unreadable date header
 *  counts as recent: showing one mail too many beats hiding a new one. */
export function inSweepWindow(
  mail: Pick<Email, "date">,
  now: number = Date.now(),
): boolean {
  const t = +new Date(mail.date);
  return Number.isNaN(t) || t >= now - SWEEP_WINDOW_HOURS * 3600_000;
}
