"use client";

import { useSyncExternalStore } from "react";

/**
 * Module-level network-health store, fed by the OUTCOMES OF REAL mail operations
 * (send / list / open) plus the browser's online/offline events. This is not a
 * decorative indicator: the pill only turns amber/red because an actual request
 * failed (most visibly an SMTP send timing out), and green because a real request
 * just succeeded. We deliberately do NOT actively ping a server on a timer —
 * navigator.onLine already covers hard offline, and a synthetic probe would both
 * cost traffic and risk disagreeing with what the user actually experiences.
 *
 * In a desktop build the machine is usually "online" even when the mail server
 * (SMTP/IMAP over the provider) is slow or unreachable, so navigator.onLine alone
 * would be misleading — the real signal is whether the app's own requests land.
 */
export type NetOp = "send" | "schedule" | "list" | "open";

export type NetHealth = {
  /** navigator.onLine — hard offline (no network interface at all). */
  online: boolean;
  /** When a real mail request last succeeded (ms epoch), or null. */
  lastOkAt: number | null;
  /** The most recent failed real request, or null once something succeeds again. */
  lastError: { op: NetOp; message: string; at: number } | null;
};

let state: NetHealth = { online: true, lastOkAt: null, lastError: null };
const listeners = new Set<() => void>();

function set(next: Partial<NetHealth>) {
  state = { ...state, ...next };
  for (const l of listeners) l();
}

/**
 * Report the outcome of a real network mail op. Call AFTER the request settles.
 *  - ok=true  → records a fresh success and clears the standing error.
 *  - ok=false → records the error (shown in the pill until the next success).
 */
export function reportNet(ok: boolean, op: NetOp, message?: string) {
  if (ok) set({ lastOkAt: Date.now(), lastError: null });
  else set({ lastError: { op, message: message ?? "", at: Date.now() } });
}

let wired = false;
function ensureWired() {
  if (wired || typeof window === "undefined") return;
  wired = true;
  state = { ...state, online: navigator.onLine };
  window.addEventListener("online", () => set({ online: true }));
  window.addEventListener("offline", () => set({ online: false }));
}

function subscribe(cb: () => void) {
  ensureWired();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

const getSnapshot = () => state;
// SSR: a stable, "nothing-known-yet" snapshot (online, no history).
const SERVER_SNAPSHOT: NetHealth = {
  online: true,
  lastOkAt: null,
  lastError: null,
};
const getServerSnapshot = () => SERVER_SNAPSHOT;

export function useNetHealth(): NetHealth {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export type NetLevel = "offline" | "unstable" | "ok" | "unknown";

/** Derive the display level. unstable = a failure more recent than any success. */
export function netLevel(h: NetHealth): NetLevel {
  if (!h.online) return "offline";
  if (h.lastError && (!h.lastOkAt || h.lastError.at >= h.lastOkAt))
    return "unstable";
  if (h.lastOkAt) return "ok";
  return "unknown";
}
