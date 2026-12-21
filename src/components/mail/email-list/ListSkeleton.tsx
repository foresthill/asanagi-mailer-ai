import { cn } from "@/lib/utils";

/**
 * Placeholder rows shown while the FIRST page of the list is still loading
 * (cold app start, before the cached fetch resolves). It mirrors the real row
 * layout — avatar + subject line + preview line + date — so the content swaps
 * in without a layout jump. A lone centered spinner reads as "frozen"; a
 * skeleton that matches the final shape reads as "loading, almost there"
 * (RULES.md: skeleton fallbacks must match the final layout shape).
 *
 * Purely presentational: no data access, no i18n text. `aria-hidden` keeps it
 * out of the accessibility tree (the surrounding region already announces the
 * loading state via aria-live).
 */

// Varied widths so the stack looks like real mail, not a grid of identical bars.
const SUBJECT_W = ["w-48", "w-64", "w-40", "w-56", "w-60", "w-44", "w-52", "w-56"];
const PREVIEW_W = ["w-3/4", "w-2/3", "w-5/6", "w-1/2", "w-4/5", "w-3/5", "w-11/12", "w-2/3"];

export function ListSkeleton({
  dense = false,
  rows = 8,
}: {
  /** Match the 上下表示 (dense) layout instead of the card layout. */
  dense?: boolean;
  /** How many placeholder rows to render. */
  rows?: number;
}) {
  const block = "rounded bg-fg-subtle/15";
  return (
    <div aria-hidden className="animate-pulse" data-testid="list-skeleton">
      {Array.from({ length: rows }).map((_, i) =>
        dense ? (
          <div
            key={i}
            className="flex items-center gap-2 border-b border-border/60 px-2.5 py-1.5"
          >
            <span className="size-1.5 shrink-0 rounded-full bg-fg-subtle/15" />
            <span className={cn("h-3 shrink-0", block, SUBJECT_W[i % SUBJECT_W.length])} />
            <span className={cn("h-3 min-w-0 flex-1", block)} />
            <span className={cn("h-3 w-10 shrink-0", block)} />
          </div>
        ) : (
          <div key={i} className="mb-0.5 rounded-xl px-3 py-3">
            <div className="flex items-start gap-3">
              <span className="mt-0.5 size-9 shrink-0 rounded-full bg-fg-subtle/15" />
              <div className="min-w-0 flex-1 space-y-2 py-0.5">
                <div className="flex items-center gap-2">
                  <span
                    className={cn("h-3.5 shrink-0", block, SUBJECT_W[i % SUBJECT_W.length])}
                  />
                  <span className={cn("ml-auto h-3 w-10 shrink-0", block)} />
                </div>
                <span className={cn("block h-3", block, PREVIEW_W[i % PREVIEW_W.length])} />
              </div>
            </div>
          </div>
        ),
      )}
    </div>
  );
}
