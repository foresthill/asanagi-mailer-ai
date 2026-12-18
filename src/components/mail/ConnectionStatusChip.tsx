"use client";

import { useState } from "react";
import { Wifi, WifiOff, RotateCcw } from "lucide-react";

import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { useNetHealth, netLevel } from "@/lib/net-health";
import { relativeTime } from "./helpers";

/**
 * Always-visible top-bar pill showing the REAL connection state, driven by the
 * outcomes of the app's own mail requests (see lib/net-health). It sits next to
 * the AI-model pill so both "am I connected?" signals live together. It turns
 * amber the moment a send/fetch fails (e.g. SMTP timeout — the frequent pain
 * point) and green again on the next success; red when the machine is offline.
 * Clicking opens a small panel with the last error and a "再確認" that re-fetches
 * the inbox to test connectivity live.
 */
export function ConnectionStatusChip({
  onRecheck,
}: {
  /** Re-fetch the current mailbox to test connectivity now (reports a fresh
   *  success/failure into the store). */
  onRecheck?: () => void;
}) {
  const { t, locale } = useI18n();
  const health = useNetHealth();
  const level = netLevel(health);
  const [open, setOpen] = useState(false);

  const dot =
    level === "offline"
      ? "bg-high"
      : level === "unstable"
        ? "bg-amber-500"
        : level === "ok"
          ? "bg-emerald-500"
          : "bg-fg-subtle";
  const label =
    level === "offline"
      ? t("net.offline")
      : level === "unstable"
        ? t("net.unstable")
        : level === "ok"
          ? t("net.ok")
          : t("net.unknown");

  const Icon = level === "offline" ? WifiOff : Wifi;

  // Localized op name for the last-error line.
  const opLabel = (op: string) =>
    op === "send"
      ? t("net.op.send")
      : op === "schedule"
        ? t("net.op.schedule")
        : op === "list"
          ? t("net.op.list")
          : t("net.op.open");

  const panel = (
    <div
      role="dialog"
      className="w-64 rounded-lg border border-border bg-surface p-3 text-left shadow-lg"
    >
      <div className="flex items-center gap-1.5 text-xs">
        <span className={cn("size-1.5 shrink-0 rounded-full", dot)} />
        <span className="font-medium text-fg">{label}</span>
      </div>
      {health.lastError && level !== "ok" && (
        <p className="mt-2 text-[11px] leading-snug text-fg-muted">
          {opLabel(health.lastError.op)}
          {health.lastError.message ? `: ${health.lastError.message}` : ""}
          <span className="text-fg-subtle">
            {" · "}
            {relativeTime(new Date(health.lastError.at).toISOString(), locale)}
          </span>
        </p>
      )}
      {health.lastOkAt && (
        <p className="mt-1.5 text-[10px] text-fg-subtle">
          {t("net.lastOk")}:{" "}
          {relativeTime(new Date(health.lastOkAt).toISOString(), locale)}
        </p>
      )}
      {onRecheck && (
        <button
          onClick={() => {
            setOpen(false);
            onRecheck();
          }}
          className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-md border border-border px-2 py-1 text-[11px] text-fg-muted transition-colors hover:bg-bg hover:text-fg"
        >
          <RotateCcw className="size-3" />
          {t("net.recheck")}
        </button>
      )}
    </div>
  );

  return (
    <div className="relative inline-flex">
      <button
        onClick={() => setOpen((o) => !o)}
        title={label}
        className="flex items-center gap-1.5 rounded-full border border-border px-2.5 py-1 text-[11px] text-fg-muted transition-colors hover:bg-surface hover:text-fg"
      >
        <Icon className="size-3.5 shrink-0" />
        <span
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            dot,
            level === "unknown" && "animate-pulse",
          )}
        />
        <span className="truncate">{label}</span>
      </button>
      {open && (
        <>
          <button
            aria-hidden
            tabIndex={-1}
            onClick={() => setOpen(false)}
            className="fixed inset-0 z-40 cursor-default"
          />
          <div className="absolute right-0 top-full z-50 mt-1">{panel}</div>
        </>
      )}
    </div>
  );
}
