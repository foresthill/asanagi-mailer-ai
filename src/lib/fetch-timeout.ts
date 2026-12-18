/**
 * fetch with a hard client-side timeout.
 *
 * The browser's own network timeout is effectively unbounded, so a request to a
 * slow/unreachable mail server (IMAP over a flaky link) would otherwise hang
 * forever — leaving a spinner turning with no error and no fallback. Bounding it
 * makes the failure SURFACE: the abort throws, the caller's catch/finally runs,
 * the spinner stops, and the UI falls back to the local cache (local-first).
 *
 * On timeout the promise rejects with an AbortError (name === "AbortError").
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  ms: number,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Timeout budgets for read paths (ms). Deliberately generous — the IMAP list
 * fetch is ~2.5s and a full-source open can be slower — so a genuinely slow but
 * OK fetch is not aborted; these only end a true hang. The cache (local SQLite)
 * path is near-instant, so it gets a short bound purely as a hang stop.
 */
export const CACHE_FETCH_TIMEOUT_MS = 10_000;
export const LIST_FETCH_TIMEOUT_MS = 30_000;
export const OPEN_FETCH_TIMEOUT_MS = 45_000;
