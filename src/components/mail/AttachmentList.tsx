"use client";

import { useRef, useState } from "react";
import { Download, DownloadCloud, Eye, FileArchive, Loader2, Paperclip, X } from "lucide-react";
import JSZip from "jszip";
import type { Attachment } from "@/lib/types";
import { getDownloadAsk, getDownloadDir } from "@/lib/download-prefs";
import { AttachmentPreview, isPreviewable } from "./AttachmentPreview";

/** True inside the Tauri desktop app (where blob `<a download>` is a no-op). */
function isDesktopApp(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** Emit an app-wide toast (MailApp listens for `asanagi:toast`). */
function toast(msg: string) {
  if (typeof window !== "undefined")
    window.dispatchEvent(new CustomEvent("asanagi:toast", { detail: msg }));
}

/** Human-readable file size. */
function fmtSize(bytes?: number): string {
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Build the zip's default filename from the mail subject (editable later in the
 *  native Save dialog). Strips characters illegal in filenames, collapses
 *  whitespace and caps the length; falls back to「添付ファイル」when the subject is
 *  empty or sanitizes to nothing. No extension here — the caller adds `.zip`. */
function zipBaseName(subject?: string): string {
  const cleaned = (subject ?? "")
    // Illegal on Windows/macOS filesystems, plus control chars.
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trim();
  return cleaned || "添付ファイル";
}

/** Last path segment of a saved path (handles both `/` and `\`). For a browser
 *  download `saveBlob` returns the bare filename, so this is a no-op there. */
function baseName(pathOrName: string): string {
  const i = Math.max(pathOrName.lastIndexOf("/"), pathOrName.lastIndexOf("\\"));
  return i >= 0 ? pathOrName.slice(i + 1) : pathOrName;
}

/** Always-non-empty error text. An empty message would surface as a blank
 *  native alert ("Asanagi" with no body) on the desktop WKWebView — avoid it.
 *  Tauri rejects with a plain string (not an Error), so keep that reason too:
 *  dropping it is what hid the missing-permission bug behind a generic text. */
function errMsg(e: unknown, fallback: string): string {
  if (typeof e === "string" && e.trim()) return `${fallback}\n${e.trim()}`;
  const m = e instanceof Error ? e.message.trim() : "";
  return m || fallback;
}

/** Whether tapping this chip should open the in-app preview (vs download直行).
 *  Desktop WKWebView can't render a PDF blob inline, so a PDF there is
 *  download-only — a tap saves it straight away instead of a dead placeholder. */
function canPreviewInline(att: Attachment): boolean {
  if (att.mimeType === "application/pdf" && isDesktopApp()) return false;
  return isPreviewable(att);
}

/** Make a filename unique within a set (for the zip): `name.ext` → `name (2).ext`. */
function uniqueName(name: string, used: Map<string, number>): string {
  const base = name || "attachment";
  const n = used.get(base);
  if (n === undefined) {
    used.set(base, 1);
    return base;
  }
  used.set(base, n + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? `${base.slice(0, dot)} (${n + 1})${base.slice(dot)}` : `${base} (${n + 1})`;
}

/**
 * Attachment chips for the reader. Bytes are fetched on demand (never cached
 * locally) and saved via fetch+Blob — the embedded-app-safe download pattern
 * that avoids session loss.
 */
export function AttachmentList({
  emailId,
  attachments,
  subject,
  bare,
}: {
  emailId: string;
  attachments: Attachment[];
  /** Mail subject — used as the default zip filename (still editable in the
   *  Save dialog). Falls back to「添付ファイル」when empty. */
  subject?: string;
  /** Drop the outer card (margin/border/bg) — for use inside a popover. */
  bare?: boolean;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [preview, setPreview] = useState<Attachment | null>(null);
  /** In-flight bulk save/zip progress (done/total), or null when idle. */
  const [bulk, setBulk] = useState<{ mode: "save" | "zip"; done: number; total: number } | null>(
    null,
  );
  /** A bulk action awaiting confirmation (many files → confirm before firing). */
  const [confirmMode, setConfirmMode] = useState<"save" | "zip" | null>(null);
  /** Set to request cancelling the running bulk loop (checked between files). */
  const cancelRef = useRef(false);
  /** Confirm before a bulk action at/above this many files (误爆 = 地獄 対策). */
  const CONFIRM_THRESHOLD = 5;

  function startBulk(mode: "save" | "zip") {
    if (attachments.length >= CONFIRM_THRESHOLD) setConfirmMode(mode);
    else void (mode === "zip" ? downloadZip() : downloadAll());
  }

  function cancelBulk() {
    cancelRef.current = true;
  }

  /** Fetch one attachment's bytes on demand (never cached locally). Always throws
   *  a non-empty, human-readable message (empty → blank native alert on desktop). */
  async function fetchBlob(att: Attachment): Promise<Blob> {
    const url = `/api/emails/${encodeURIComponent(emailId)}/attachment/${encodeURIComponent(att.id)}`;
    let res: Response;
    try {
      res = await fetch(url);
    } catch {
      // Network error (offline / flaky connection): fetch rejects with no useful body.
      throw new Error("ネットワークに接続できませんでした。電波の良い場所で再度お試しください。");
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(body.trim() || `添付を取得できませんでした（${res.status}）`);
    }
    return res.blob();
  }

  /** Save a blob as a file. Browser: fetch+Blob anchor (embedded-app safe).
   *  Desktop (Tauri): the WebView ignores blob `<a download>`, so hand the bytes
   *  to the native Save dialog / download folder instead.
   *  Returns the saved reference, or null if the user cancelled:
   *   - Desktop: the ACTUAL saved absolute path (the user may have renamed it in
   *     the Save dialog) — used for the real-name toast and the「開く」action.
   *   - Browser: the filename (no path is available for an anchor download). */
  async function saveBlob(blob: Blob, filename: string): Promise<string | null> {
    if (isDesktopApp()) {
      const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
      const { invoke } = await import("@tauri-apps/api/core");
      if (!getDownloadAsk()) {
        // Direct-save to the default folder (no dialog). Returns the saved path.
        return await invoke<string>("save_file_to_dir", {
          dir: getDownloadDir(),
          filename,
          bytes,
        });
      }
      // Returns the saved path, or null if the user cancelled — not an error.
      return await invoke<string | null>("save_file_dialog", { filename, bytes });
    }

    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(objectUrl);
    return filename;
  }

  /** Save one attachment's bytes as a file. Returns the saved path/name, or null. */
  async function saveOne(att: Attachment): Promise<string | null> {
    return saveBlob(await fetchBlob(att), att.filename);
  }

  /** Report a completed save. On desktop with the Save dialog enabled, `saved` is
   *  the real saved path: show a native「保存しました」notice with an「開く」action
   *  (opens the file with the OS default app). Otherwise just toast the real name.
   *  `saved` must be non-null (caller handled the cancel case). */
  async function notifySaved(saved: string) {
    const name = baseName(saved);
    // Only the dialog-save path gives a real filesystem path worth opening; the
    // direct-save ("don't ask") path and the browser keep the quiet toast.
    if (isDesktopApp() && getDownloadAsk()) {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("notify_saved_with_open", { name, path: saved });
    } else {
      toast(`「${name}」を保存しました`);
    }
  }

  async function download(att: Attachment) {
    setBusy(att.id);
    let saved: string | null = null;
    try {
      saved = await saveOne(att);
    } catch (e) {
      // Only the save itself failing is a real download failure.
      alert(errMsg(e, "ダウンロードに失敗しました"));
      setBusy(null);
      return;
    }
    setBusy(null);
    // Save succeeded (or was cancelled → null). The post-save notice/「開く」is
    // best-effort: if it throws, the file is ALREADY saved, so fall back to a
    // success toast — never report a download failure (#572 false-negative fix).
    if (saved !== null) {
      try {
        await notifySaved(saved);
      } catch (e) {
        console.warn("[attachment] post-save notice failed:", e);
        toast(`「${baseName(saved)}」を保存しました`);
      }
    }
  }

  /** Download every attachment as separate files (each saved individually).
   *  Sequential with a short gap so the browser doesn't drop rapid-fire saves.
   *  Shows progress and can be cancelled mid-run (checked between files). */
  async function downloadAll() {
    cancelRef.current = false;
    const total = attachments.length;
    setBusy("*");
    setBulk({ mode: "save", done: 0, total });
    const failed: string[] = [];
    let saved = 0;
    for (let i = 0; i < attachments.length; i++) {
      if (cancelRef.current) break;
      try {
        if ((await saveOne(attachments[i])) !== null) saved++;
      } catch {
        failed.push(attachments[i].filename);
      }
      setBulk({ mode: "save", done: i + 1, total });
      if (!cancelRef.current && i < attachments.length - 1)
        await new Promise((r) => setTimeout(r, 250));
    }
    const cancelled = cancelRef.current;
    setBulk(null);
    setBusy(null);
    if (saved > 0) toast(`${saved}件の添付を保存しました${cancelled ? "（中断）" : ""}`);
    else if (cancelled) toast("保存を中断しました");
    if (failed.length) alert(`一部の添付を取得できませんでした:\n${failed.join("\n")}`);
  }

  /** Bundle every attachment into ONE .zip and save it (one file, one dialog).
   *  Zipping happens in-app (JSZip) so bytes never leave the device beyond the
   *  same-origin attachment fetch — keeps the local-first guarantee. The fetch
   *  phase shows progress and can be cancelled (no partial zip is saved). */
  async function downloadZip() {
    cancelRef.current = false;
    const total = attachments.length;
    setBusy("zip");
    setBulk({ mode: "zip", done: 0, total });
    const failed: string[] = [];
    try {
      const zip = new JSZip();
      const used = new Map<string, number>();
      let added = 0;
      for (let i = 0; i < attachments.length; i++) {
        if (cancelRef.current) break;
        try {
          const blob = await fetchBlob(attachments[i]);
          zip.file(uniqueName(attachments[i].filename, used), blob);
          added++;
        } catch {
          failed.push(attachments[i].filename);
        }
        setBulk({ mode: "zip", done: i + 1, total });
      }
      if (cancelRef.current) {
        toast("zip作成を中断しました");
        return;
      }
      if (added === 0) {
        alert("添付を取得できませんでした");
        return;
      }
      const zipBlob = await zip.generateAsync({ type: "blob" });
      // Default the zip name to the mail subject (editable in the Save dialog).
      const saved = await saveBlob(zipBlob, `${zipBaseName(subject)}.zip`);
      // Single resulting file → same real-name/「開く」treatment as one attachment.
      // The post-save notice is best-effort (never fail a completed save over it).
      if (saved !== null) {
        try {
          await notifySaved(saved);
        } catch (e) {
          console.warn("[attachment] post-save notice failed:", e);
          toast(`「${baseName(saved)}」を保存しました`);
        }
      }
      if (failed.length) alert(`一部の添付を取得できませんでした:\n${failed.join("\n")}`);
    } catch (e) {
      alert(errMsg(e, "zipの作成に失敗しました"));
    } finally {
      setBulk(null);
      setBusy(null);
    }
  }

  return (
    <>
    <div className={bare ? "" : "mt-5 rounded-xl border border-border bg-surface px-3.5 py-2.5"}>
      <div className="mb-1.5 flex flex-wrap items-center gap-2">
        <p className="flex items-center gap-1.5 text-xs font-medium text-fg-muted">
          <Paperclip className="size-3.5" />
          添付ファイル {attachments.length}件
        </p>
        {attachments.length > 1 ? (
          bulk ? (
            // Running: live progress + cancel (全キャンセル).
            <div className="flex items-center gap-2 text-[11px] text-fg-muted">
              <Loader2 className="size-3 animate-spin" />
              <span>
                {bulk.mode === "zip" ? "zipにまとめ中" : "保存中"} {bulk.done}/{bulk.total}
              </span>
              <button
                onClick={cancelBulk}
                title="残りの保存を中止"
                className="flex items-center gap-1 rounded-md border border-border bg-bg px-2 py-0.5 text-fg-muted transition-colors hover:border-high hover:text-high"
              >
                <X className="size-3" />
                {bulk.mode === "zip" ? "キャンセル" : "全てキャンセル"}
              </button>
            </div>
          ) : confirmMode ? (
            // Confirm before firing a many-file bulk action (誤爆対策).
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-muted">
              <span>
                {attachments.length}件を
                {confirmMode === "zip" ? "zipにまとめて保存" : "個別に保存"}します。よろしいですか？
              </span>
              <button
                onClick={() => {
                  const m = confirmMode;
                  setConfirmMode(null);
                  void (m === "zip" ? downloadZip() : downloadAll());
                }}
                className="rounded-md border border-border bg-bg px-2 py-0.5 text-fg-muted transition-colors hover:border-accent hover:text-accent"
              >
                実行
              </button>
              <button
                onClick={() => setConfirmMode(null)}
                className="rounded-md px-2 py-0.5 text-fg-subtle transition-colors hover:text-fg"
              >
                やめる
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <button
                onClick={() => startBulk("save")}
                disabled={busy !== null}
                title="添付を1つずつ個別ファイルで保存"
                className="flex items-center gap-1 rounded-md border border-border bg-bg px-2 py-0.5 text-[11px] text-fg-muted transition-colors hover:border-accent hover:text-accent disabled:opacity-60"
              >
                <DownloadCloud className="size-3" />
                全てダウンロード
              </button>
              <button
                onClick={() => startBulk("zip")}
                disabled={busy !== null}
                title="添付を1つのzipにまとめて保存"
                className="flex items-center gap-1 rounded-md border border-border bg-bg px-2 py-0.5 text-[11px] text-fg-muted transition-colors hover:border-accent hover:text-accent disabled:opacity-60"
              >
                <FileArchive className="size-3" />
                zipでまとめる
              </button>
            </div>
          )
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2">
        {attachments.map((att) => {
          const canPreview = canPreviewInline(att);
          return (
            <div
              key={att.id}
              className="flex max-w-full items-center rounded-lg border border-border bg-bg text-xs transition-colors hover:border-accent"
            >
              <button
                onClick={() => (canPreview ? setPreview(att) : download(att))}
                disabled={busy !== null}
                title={canPreview ? `${att.filename} をプレビュー` : `${att.filename} をダウンロード`}
                className="flex min-w-0 items-center gap-2 px-3 py-1.5 text-left transition-colors hover:text-accent disabled:opacity-60"
              >
                {busy === att.id ? (
                  <Loader2 className="size-4 shrink-0 animate-spin" />
                ) : canPreview ? (
                  <Eye className="size-4 shrink-0 text-fg-subtle" />
                ) : (
                  <Download className="size-4 shrink-0 text-fg-subtle" />
                )}
                <span className="min-w-0 truncate">{att.filename}</span>
                {att.size ? (
                  <span className="shrink-0 text-fg-subtle">{fmtSize(att.size)}</span>
                ) : null}
              </button>
              {canPreview ? (
                <button
                  onClick={() => download(att)}
                  disabled={busy !== null}
                  title={`${att.filename} をダウンロード`}
                  className="mr-1 grid size-7 shrink-0 place-items-center rounded-md text-fg-subtle transition-colors hover:text-accent disabled:opacity-60"
                >
                  <Download className="size-3.5" />
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
      {preview ? (
        <AttachmentPreview
          emailId={emailId}
          att={preview}
          onClose={() => setPreview(null)}
          onDownload={download}
        />
      ) : null}
    </>
  );
}
