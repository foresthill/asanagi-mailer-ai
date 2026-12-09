"use client";

/**
 * Per-device toggles for date annotators (旧暦/六曜/月齢). Like the other *-prefs modules,
 * these are UI conveniences stored in localStorage. All annotators default OFF, so the
 * SSR/first-render snapshot is empty and there is no hydration mismatch — the client
 * enriches dates only after mount, driven by useSyncExternalStore.
 */

import { useSyncExternalStore } from "react";
import { ANNOTATOR_ORDER, type AnnotatorId } from "./datefmt/annotator";
import { registerBuiltinAnnotators } from "./datefmt/annotators";

registerBuiltinAnnotators();

const KEY = "asanagi:date-annotators";
const EMPTY: ReadonlySet<string> = new Set();

let cache: ReadonlySet<string> | null = null;
const listeners = new Set<() => void>();

function read(): ReadonlySet<string> {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return EMPTY;
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr.filter((x) => typeof x === "string")) : EMPTY;
  } catch {
    return EMPTY;
  }
}

function getSnapshot(): ReadonlySet<string> {
  if (!cache) cache = read();
  return cache;
}

function getServerSnapshot(): ReadonlySet<string> {
  return EMPTY;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function isAnnotatorEnabled(id: AnnotatorId): boolean {
  return getSnapshot().has(id);
}

export function setAnnotatorEnabled(id: AnnotatorId, on: boolean): void {
  const next = new Set(getSnapshot());
  if (on) next.add(id);
  else next.delete(id);
  cache = next;
  try {
    localStorage.setItem(KEY, JSON.stringify([...next]));
  } catch {
    /* ignore — the toggle still applies for this session */
  }
  for (const l of listeners) l();
}

/** React hook: the set of enabled annotator ids. Stable across renders until changed. */
export function useDateAnnotators(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/* ───────────────── 日時の表示形式（相対 / 絶対）───────────────── */

export type DateFormatMode = "relative" | "absolute";

const MODE_KEY = "asanagi:date-format-mode";
let modeCache: DateFormatMode | null = null;
const modeListeners = new Set<() => void>();

function readMode(): DateFormatMode {
  try {
    return localStorage.getItem(MODE_KEY) === "absolute" ? "absolute" : "relative";
  } catch {
    return "relative";
  }
}

function getModeSnapshot(): DateFormatMode {
  if (!modeCache) modeCache = readMode();
  return modeCache;
}

// SSR/初回は従来挙動の「相対」。既定が relative なのでハイドレーション不一致は起きない。
function getModeServerSnapshot(): DateFormatMode {
  return "relative";
}

function subscribeMode(cb: () => void): () => void {
  modeListeners.add(cb);
  return () => modeListeners.delete(cb);
}

export function setDateFormatMode(mode: DateFormatMode): void {
  modeCache = mode;
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch {
    /* ignore — the choice still applies for this session */
  }
  for (const l of modeListeners) l();
}

/** React hook: 一覧の日時表示モード（相対/絶対）。 */
export function useDateFormatMode(): DateFormatMode {
  return useSyncExternalStore(subscribeMode, getModeSnapshot, getModeServerSnapshot);
}

export { ANNOTATOR_ORDER };
export type { AnnotatorId };
