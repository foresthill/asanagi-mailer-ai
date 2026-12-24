"use client";

import { useEffect, useState } from "react";
import { Download, FileText, Loader2, Paperclip, X } from "lucide-react";
import type { Attachment } from "@/lib/types";

/** Which attachments we can render inline. Images and PDF only; everything else
 *  stays download-first. Exported so the chip can pick the preview vs download
 *  primary action without duplicating the rule. */
export function isPreviewable(att: Attachment): boolean {
  return att.mimeType.startsWith("image/") || att.mimeType === "application/pdf";
}

/** True inside the Tauri desktop app (WKWebView). */
function isDesktopApp(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** How long to wait for the preview bytes before giving up (flaky network). */
const PREVIEW_TIMEOUT_MS = 20_000;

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
 * Desktop caveat: the Tauri WKWebView does not reliably render a PDF blob in an
 * iframe (it comes up blank). So on desktop we skip the fetch for PDFs entirely
 * and show a download-to-view placeholder instead of a blank frame. Images still
 * render inline (WKWebView handles `<img>` object URLs fine).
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
  const isImage = att.mimeType.startsWith("image/");
  const isPdf = att.mimeType === "application/pdf";
  // WKWebView can't inline a PDF blob → don't even fetch; show the fallback card.
  const desktopPdfFallback = isDesktopApp() && isPdf;
  const willRenderInline = (isImage || isPdf) && !desktopPdfFallback;

  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Fetch the bytes once (only when we actually render inline), with a timeout so
  // a flaky connection fails loudly instead of spinning forever. Revoke on unmount.
  useEffect(() => {
    if (!willRenderInline) return;
    let cancelled = false;
    let objectUrl: string | null = null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PREVIEW_TIMEOUT_MS);
    (async () => {
      try {
        const res = await fetch(
          `/api/emails/${encodeURIComponent(emailId)}/attachment/${encodeURIComponent(att.id)}`,
          { signal: controller.signal },
        );
        if (!res.ok) {
          const body = await res.text().catch(() => "");
          throw new Error(body.trim() || `読み込めませんでした（${res.status}）`);
        }
        const blob = await res.blob();
        objectUrl = URL.createObjectURL(blob);
        if (cancelled) URL.revokeObjectURL(objectUrl);
        else setUrl(objectUrl);
      } catch (e) {
        if (cancelled) return;
        const aborted = e instanceof DOMException && e.name === "AbortError";
        setError(
          aborted
            ? "ネットワークが不安定で読み込めませんでした。「ダウンロード」をお試しください。"
            : e instanceof Error && e.message.trim()
              ? e.message.trim()
              : "プレビューを読み込めませんでした。",
        );
      } finally {
        clearTimeout(timer);
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [emailId, att.id, willRenderInline]);

  // Esc closes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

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
          {desktopPdfFallback ? (
            // WKWebView can't show the PDF inline → actionable placeholder, no blank frame.
            <div className="grid h-full place-items-center p-6 text-center">
              <div className="max-w-xs">
                <FileText className="mx-auto size-10 text-fg-subtle" />
                <p className="mt-3 text-sm text-fg-muted">
                  このアプリ内ではPDFを直接表示できません。ダウンロードしてお使いください。
                </p>
                <button
                  onClick={() => onDownload(att)}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-lg border border-border px-3.5 py-2 text-sm text-fg-muted transition-colors hover:border-accent hover:text-accent"
                >
                  <Download className="size-4" />
                  ダウンロード
                </button>
              </div>
            </div>
          ) : error ? (
            <div className="grid h-full place-items-center p-6 text-center text-sm text-fg-muted">
              <div>
                <p>{error}</p>
                <button
                  onClick={() => onDownload(att)}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs transition-colors hover:border-accent hover:text-accent"
                >
                  <Download className="size-3.5" />
                  ダウンロード
                </button>
              </div>
            </div>
          ) : !url ? (
            <div className="grid h-full place-items-center text-fg-subtle">
              <div className="text-center">
                <Loader2 className="mx-auto size-6 animate-spin" />
                <p className="mt-2 text-xs">
                  読み込み中…{att.size ? `（${fmtSize(att.size)}）` : ""}
                </p>
              </div>
            </div>
          ) : isImage ? (
            <div className="grid min-h-full place-items-center p-4">
              {/* eslint-disable-next-line @next/next/no-img-element -- object URL of a fetched blob, not a remote asset */}
              <img src={url} alt={att.filename} className="max-h-full max-w-full object-contain" />
            </div>
          ) : (
            // PDF in a real browser (object URL iframe works there).
            <iframe src={url} title={att.filename} className="h-full w-full" />
          )}
        </div>
      </div>
    </div>
  );
}
