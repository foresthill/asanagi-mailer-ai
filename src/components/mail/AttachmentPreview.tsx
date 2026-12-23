"use client";

import { useEffect, useState } from "react";
import { Download, Loader2, Paperclip, X } from "lucide-react";
import type { Attachment } from "@/lib/types";

/** Which attachments we can render inline. Images and PDF only; everything else
 *  stays download-first. Exported so the chip can pick the preview vs download
 *  primary action without duplicating the rule. */
export function isPreviewable(att: Attachment): boolean {
  return att.mimeType.startsWith("image/") || att.mimeType === "application/pdf";
}

/** Human-readable file size (local copy — importing from AttachmentList would
 *  create an import cycle, since that file imports this one). */
function fmtSize(bytes?: number): string {
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * In-app preview for one attachment. Bytes are fetched on demand (same endpoint
 * as download, never cached locally — local-first) and shown via an object URL:
 * `<img>` for images, `<iframe>` for PDF. Download stays available from here.
 *
 * Desktop caveat: inline PDF rendering in the Tauri WKWebView is not guaranteed,
 * so the footer always points at「ダウンロード」as the fallback.
 */
export function AttachmentPreview({
  emailId,
  att,
  onClose,
  onDownload,
}: {
  emailId: string;
  att: Attachment;
  onClose: () => void;
  /** Reuse the reader's download (keeps the saved-name toast /「開く」behaviour). */
  onDownload: (att: Attachment) => void;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Fetch the bytes once and expose them as an object URL; revoke on unmount.
  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    (async () => {
      try {
        const res = await fetch(
          `/api/emails/${encodeURIComponent(emailId)}/attachment/${encodeURIComponent(att.id)}`,
        );
        if (!res.ok) throw new Error(await res.text().catch(() => "プレビューを読み込めませんでした"));
        const blob = await res.blob();
        objectUrl = URL.createObjectURL(blob);
        if (cancelled) URL.revokeObjectURL(objectUrl);
        else setUrl(objectUrl);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : "プレビューを読み込めませんでした");
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [emailId, att.id]);

  // Esc closes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const isImage = att.mimeType.startsWith("image/");
  const isPdf = att.mimeType === "application/pdf";

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="flex h-[min(85vh,900px)] w-[min(900px,92vw)] flex-col overflow-hidden rounded-2xl border border-border bg-surface shadow-[var(--shadow)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-border px-4 py-3">
          <Paperclip className="size-4 shrink-0 text-accent" />
          <span className="min-w-0 truncate text-sm font-medium" title={att.filename}>
            {att.filename}
          </span>
          {att.size ? <span className="shrink-0 text-xs text-fg-subtle">{fmtSize(att.size)}</span> : null}
          <button
            onClick={() => onDownload(att)}
            title="ダウンロード"
            className="ml-auto flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs text-fg-muted transition-colors hover:border-accent hover:text-accent"
          >
            <Download className="size-3.5" />
            ダウンロード
          </button>
          <button
            onClick={onClose}
            title="閉じる"
            className="grid size-7 place-items-center rounded-md text-fg-muted hover:bg-surface-2"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="relative flex-1 overflow-auto bg-bg">
          {error ? (
            <div className="grid h-full place-items-center p-6 text-center text-sm text-fg-muted">
              <div>
                <p>{error}</p>
                <button
                  onClick={() => onDownload(att)}
                  className="mt-3 rounded-lg border border-border px-3 py-1.5 text-xs transition-colors hover:border-accent hover:text-accent"
                >
                  ダウンロードして開く
                </button>
              </div>
            </div>
          ) : !url ? (
            <div className="grid h-full place-items-center text-fg-subtle">
              <Loader2 className="size-6 animate-spin" />
            </div>
          ) : isImage ? (
            <div className="grid min-h-full place-items-center p-4">
              {/* eslint-disable-next-line @next/next/no-img-element -- object URL of a fetched blob, not a remote asset */}
              <img src={url} alt={att.filename} className="max-h-full max-w-full object-contain" />
            </div>
          ) : isPdf ? (
            <iframe src={url} title={att.filename} className="h-full w-full" />
          ) : (
            <div className="grid h-full place-items-center p-6 text-sm text-fg-muted">
              このファイルはプレビューに対応していません。
            </div>
          )}
        </div>

        {isPdf ? (
          <p className="border-t border-border px-4 py-2 text-[11px] text-fg-subtle">
            PDFが表示されない場合は「ダウンロード」から保存してお使いください。
          </p>
        ) : null}
      </div>
    </div>
  );
}
