/**
 * Date annotators — the first (deliberately tiny) extension point in Asanagi.
 *
 * An annotator takes a calendar day and returns an optional short string to APPEND to a
 * date that is already displayed (旧暦, 六曜, 月齢, …). It is a pure function with ZERO
 * data access: it cannot read mail, keys, or the network — only the date. That is exactly
 * why it is a safe first "plugin" shape: it can't violate local-first. For now annotators
 * are bundled in-app (see annotators.ts); loading external code is intentionally NOT done.
 *
 * Note: this layer is display-only. It is NEVER applied to text written into outgoing mail
 * (e.g. the quote attribution in compose.ts keeps using the plain formatter).
 */

import type { LunarDate } from "./lunar";
import { toLunar } from "./lunar";

export type DateVariant = "list" | "reader" | "tooltip";

export interface AnnotateContext {
  y: number;
  m: number; // 1..12
  d: number;
  lunar: LunarDate | null; // computed once, shared by 旧暦-derived annotators
  variant: DateVariant;
}

export interface DateAnnotator {
  /** stable id, also the settings key and i18n label key suffix */
  id: string;
  /** return the suffix to show, or null to show nothing for this date */
  annotate(ctx: AnnotateContext): string | null;
}

// Fixed display order (settings list follows this too).
export const ANNOTATOR_ORDER = ["lunar", "rokuyo", "moonage"] as const;
export type AnnotatorId = (typeof ANNOTATOR_ORDER)[number];

const registry = new Map<string, DateAnnotator>();

export function registerAnnotator(a: DateAnnotator): void {
  registry.set(a.id, a);
}

/** Compute the enabled annotations for an ISO date, in ANNOTATOR_ORDER. */
export function annotate(
  iso: string,
  enabled: ReadonlySet<string>,
  variant: DateVariant,
): string[] {
  if (!enabled.size) return [];
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return [];
  const y = dt.getFullYear();
  const m = dt.getMonth() + 1;
  const d = dt.getDate();
  const lunar = toLunar(y, m, d);
  const ctx: AnnotateContext = { y, m, d, lunar, variant };
  const out: string[] = [];
  for (const id of ANNOTATOR_ORDER) {
    if (!enabled.has(id)) continue;
    const s = registry.get(id)?.annotate(ctx);
    if (s) out.push(s);
  }
  return out;
}

/** Append enabled annotations to a base string (for tooltips/titles). */
export function appendAnnotations(
  base: string,
  iso: string,
  enabled: ReadonlySet<string>,
  variant: DateVariant,
  sep = "・",
): string {
  const a = annotate(iso, enabled, variant);
  return a.length ? `${base}${sep}${a.join(sep)}` : base;
}
