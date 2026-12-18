"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import DOMPurify from "dompurify";
import { ImageOff, Image as ImageIcon } from "lucide-react";
import { parseTerms } from "./highlight";

/**
 * Safe rich rendering of HTML mail:
 *  - DOMPurify strips scripts / event handlers / dangerous markup
 *  - rendered inside a sandboxed iframe (no scripts; links open in new tabs)
 *  - remote images are BLOCKED by default (tracking-pixel privacy, local-first)
 *    and loaded only when the user opts in per email
 */
/**
 * Wrap search-term matches in <mark class="asanagi-hl"> inside the parsed mail
 * DOM (text nodes only — never touches tags/attributes, so markup can't break).
 * Case-insensitive; skips script/style. Runs on the already-sanitized doc.
 */
function highlightDom(doc: Document, terms: string[]) {
  if (!terms.length) return;
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lowTerms = terms.map((t) => t.toLowerCase());
  const re = new RegExp(`(${terms.map(escapeRe).join("|")})`, "gi");
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const tag = node.parentElement?.tagName;
      if (!tag || tag === "SCRIPT" || tag === "STYLE" || tag === "MARK") {
        return NodeFilter.FILTER_REJECT;
      }
      const v = (node.nodeValue ?? "").toLowerCase();
      return lowTerms.some((t) => v.includes(t)) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  const targets: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) targets.push(n as Text);
  for (const node of targets) {
    const text = node.nodeValue ?? "";
    const frag = doc.createDocumentFragment();
    re.lastIndex = 0;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      if (m.index > last) frag.appendChild(doc.createTextNode(text.slice(last, m.index)));
      const mark = doc.createElement("mark");
      mark.className = "asanagi-hl";
      mark.textContent = m[0];
      frag.appendChild(mark);
      last = m.index + m[0].length;
      if (m.index === re.lastIndex) re.lastIndex++; // guard against zero-width
    }
    if (last < text.length) frag.appendChild(doc.createTextNode(text.slice(last)));
    node.parentNode?.replaceChild(frag, node);
  }
}

/** Reply-history markers used by the major clients. Conservative on purpose:
 *  we do NOT fold a bare <blockquote> (often a legitimate inline quote). */
const QUOTE_SELECTOR =
  "blockquote[type='cite'], .gmail_quote, div[class*='gmail_quote'], .moz-cite-prefix, [id*='divRplyFwdMsg']";

/** Collapse the quoted reply history. When `show` is false, remove the marker
 *  and everything after it (keeping the new content). Returns whether a quote
 *  was present, so the caller can offer a toggle. */
function foldQuote(doc: Document, show: boolean): boolean {
  const marker = doc.querySelector(QUOTE_SELECTOR);
  if (!marker) return false;
  if (show) return true;
  let node: Node = marker;
  let removedMarker = false;
  while (node.nodeName !== "BODY") {
    const parent = node.parentNode;
    if (!parent) break;
    while (node.nextSibling) parent.removeChild(node.nextSibling);
    if (!removedMarker) {
      parent.removeChild(node);
      removedMarker = true;
    }
    node = parent;
  }
  return true;
}

/** Would folding the quote leave any visible new content? Clones the body so the
 *  check is non-destructive, then removes the quote marker and everything after
 *  it (mirroring foldQuote). Empty (whitespace only, no image) → the whole mail
 *  IS the quote (本文なし転送 / 全文引用) and folding would blank the body. */
function hasNewContentOutsideQuote(doc: Document): boolean {
  const clone = doc.body.cloneNode(true) as HTMLElement;
  const marker = clone.querySelector(QUOTE_SELECTOR);
  if (!marker) return true; // no quote → everything is new content
  let node: Node = marker;
  let removedMarker = false;
  while (node.nodeName !== "BODY") {
    const parent = node.parentNode;
    if (!parent) break;
    while (node.nextSibling) parent.removeChild(node.nextSibling);
    if (!removedMarker) {
      parent.removeChild(node);
      removedMarker = true;
    }
    node = parent;
  }
  const text = (clone.textContent ?? "").replace(/\s+/g, "");
  return text.length > 0 || clone.querySelector("img") != null;
}

export function HtmlMailView({
  html,
  fontScale = 1,
  embedded = false,
  highlight,
}: {
  html: string;
  fontScale?: number;
  /** Inside a thread card: drop the frame (border/rounded/top margin) so the
   *  card's own padding is the only padding — no "box inside a box". */
  embedded?: boolean;
  /** Search query to highlight in the mail body (search mode only). */
  highlight?: string;
}) {
  const [showImages, setShowImages] = useState(false);
  const [showQuote, setShowQuote] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  // アプリのダーク状態(<html data-theme>)を監視し、iframe 内のメール本文も
  // 一緒にダーク化する（HTMLメールは白前提だが、body 背景を指定していない
  // 素朴なメールはそのまま暗転できる＝Apple Mail 的な扱い）。
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const read = () => setDark(document.documentElement.dataset.theme === "dark");
    read();
    const obs = new MutationObserver(read);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);

  const { srcDoc, blockedImages, images, hasQuote } = useMemo(() => {
    const clean = DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ["form", "input", "button"],
    });

    // Neutralize remote images unless the user opted in.
    let blocked = 0;
    const imgSrcs: string[] = []; // コピー/保存できる「意味のある」画像URL（重複・1x1除外）
    const doc = new DOMParser().parseFromString(clean, "text/html");
    doc.querySelectorAll("img").forEach((img) => {
      const src = img.getAttribute("src") ?? "";
      if (/^https?:/i.test(src)) {
        blocked++;
        // トラッキング用1x1やスペーサーは除外。重複も除く。上限で肥大化防止。
        const w = parseInt(img.getAttribute("width") ?? "", 10);
        const h = parseInt(img.getAttribute("height") ?? "", 10);
        const tiny = (w > 0 && w <= 2) || (h > 0 && h <= 2);
        if (!tiny && imgSrcs.length < 60 && !imgSrcs.includes(src)) {
          imgSrcs.push(src);
        }
        if (!showImages) {
          img.setAttribute("data-blocked-src", src);
          img.removeAttribute("src");
          img.setAttribute("alt", img.getAttribute("alt") || "（画像ブロック中）");
          img.setAttribute(
            "style",
            `${img.getAttribute("style") ?? ""};background:#f1f0ee;min-height:24px;`,
          );
        }
      }
    });

    highlightDom(doc, parseTerms(highlight));

    // Fold the quoted history by default. When searching, keep it expanded so a
    // match inside the quote isn't hidden.
    const forceShow = showQuote || !!highlight?.trim();
    // 全文が引用（新規本文なし）のメールは、畳むと本文が真っ白になる → 畳まず
    // 全文表示する（プレーンテキスト版 QuotedText の hasNewText ガードと同趣旨）。
    const allQuote = !forceShow && !hasNewContentOutsideQuote(doc);
    const hasQuote = foldQuote(doc, forceShow || allQuote);
    // 畳むと空になるメールでは「隠す」トグルを出さない（押しても真っ白なため）。
    const offerToggle = hasQuote && !allQuote;

    // ライト/ダークで本文の地色・文字色・リンク色を切替。padding は両モードで
    // ゆとりを持たせる（枠に文字がベタ付き＝「padding0」の見栄えを解消）。
    const c = dark
      ? { bg: "#15151a", fg: "#e6e6ea", link: "#8b7dff", quoteBar: "#3a3a44", quoteFg: "#9a9aa6", hl: "#8a6d3b" }
      : { bg: "#ffffff", fg: "#2b2a28", link: "#5a52c7", quoteBar: "#ddd", quoteFg: "#666", hl: "#fde68a" };
    const body = doc.body.innerHTML;
    return {
      blockedImages: blocked,
      images: imgSrcs,
      hasQuote: offerToggle,
      srcDoc: `<!doctype html><html><head><meta charset="utf-8">
<style>
  html { color-scheme: ${dark ? "dark" : "light"}; }
  body { margin: 0; padding: 14px 16px; background: ${c.bg}; font-family: -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif;
         font-size: ${Math.round(15 * fontScale)}px; line-height: 1.7; color: ${c.fg}; word-break: break-word; }
  img { max-width: 100%; height: auto; }
  table { max-width: 100%; }
  a { color: ${c.link}; }
  blockquote { border-left: 2px solid ${c.quoteBar}; margin-left: 0; padding-left: 1em; color: ${c.quoteFg}; }
  mark.asanagi-hl { background: ${c.hl}; color: inherit; border-radius: 2px; padding: 0 1px; }${
    dark
      ? `
  /* ダーク時: メール自身の濃い文字色/白背景(color:#111 等)で不可視になるのを防ぐ。
     子要素の文字を明色に、背景を透過してbodyの地色に載せ、必ず読めるようにする
     （リンク・ハイライトは維持）。body 自身の地色は保持。 */
  body * { color: ${c.fg} !important; background-color: transparent !important; border-color: ${c.quoteBar} !important; }
  body a, body a * { color: ${c.link} !important; }
  body mark.asanagi-hl, body mark.asanagi-hl * { background: ${c.hl} !important; color: #1a1a1e !important; }`
      : ""
  }
</style></head><body>${body}</body></html>`,
    };
  }, [html, showImages, fontScale, highlight, showQuote, dark]);

  // Sized to content. sandbox has NO allow-scripts, so allow-same-origin is
  // safe here and lets us measure the document height.
  const fit = () => {
    const el = iframeRef.current;
    const h = el?.contentDocument?.documentElement?.scrollHeight;
    if (el && h) el.style.height = `${Math.min(h + 8, 20000)}px`;
    // 検索で開いても一致箇所へ自動スクロールしない（「クリックしたメールが頭から
    // 出る」を優先）。一致語は asanagi-hl のハイライトで示すだけに留める。
  };

  // Open external links from the mail body in the OS browser. The body is a
  // sandboxed iframe WITHOUT allow-scripts (email JS never runs) and WITHOUT
  // allow-popups; there is no `<base target="_blank">`. `allow-same-origin` lets
  // the parent listen for clicks on the iframe document (see handleLoad, capture
  // phase) and route http(s) links through the `open_external` Tauri command on
  // desktop, or window.open in a plain browser. We always preventDefault first so
  // the sandboxed frame never tries to navigate itself to the link.
  const onBodyLinkClick = (e: Event) => {
    if (e.defaultPrevented) return;
    const target = e.target as HTMLElement | null;
    const a = target?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!a) return;
    const href = a.href; // resolved absolute
    if (!/^https?:\/\//i.test(href)) return; // only http(s)
    const isDesktop =
      typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    // アンカーの既定ナビゲーションを必ず止めてから明示的にルートする（止めないと
    // サンドボックス iframe が自分自身を遷移させようとする）。デスクトップは
    // open_external で OS ブラウザへ。invoke が落ちたとき（従来は .catch で握り潰して
    // 無言で失敗していた）は原因をログに残しつつ window.open にフォールバック。
    // ブラウザ版は window.open で新規タブ。
    e.preventDefault();
    if (isDesktop) {
      void import("@tauri-apps/api/core")
        .then(({ invoke }) => invoke("open_external", { url: href }))
        .catch((err) => {
          // デスクトップ(WKWebView)では window.open は新規ウィンドウを開けず、
          // アプリ画面そのものを外部URLへ遷移させてしまう＝「戻るボタンが無く戻れない」
          // 状態を作る。だからフォールバックでアプリを絶対に遷移させない。開けなかった
          // ことを知らせ、URLをクリップボードにコピーして手動で開けるようにする。
          console.error("[asanagi] open_external failed", err);
          const notify = (msg: string) =>
            window.dispatchEvent(
              new CustomEvent("asanagi:toast", { detail: msg }),
            );
          navigator.clipboard
            ?.writeText(href)
            .then(() => notify("ブラウザで開けませんでした。URLをコピーしました"))
            .catch(() => notify("ブラウザで開けませんでした"));
        });
    } else {
      window.open(href, "_blank", "noopener,noreferrer");
    }
  };

  // Runs on every (re)load of the iframe document, which is a fresh document each
  // time srcDoc changes; listeners on the old document go away with it.
  const handleLoad = () => {
    fit();
    const doc = iframeRef.current?.contentDocument;
    if (!doc) {
      // allow-same-origin が効かず contentDocument に触れない＝リンク傍受も本文の
      // 高さ合わせも出来ない状態。切り分け用に残す（通常は到達しない）。
      console.warn("[asanagi] mail iframe contentDocument unavailable");
      return;
    }
    // キャプチャ段階で登録する。バブル段階だと、WKWebView がアンカーの既定動作
    // （target=_blank の新規ウィンドウ要求＝デスクトップでは無反応）を先に処理して
    // しまい、本文中リンクのクリックがここまで届かず「HTML表示だとリンクが開かない」
    // になっていた。キャプチャはアンカーの既定動作より前に走るので、ここで必ず
    // preventDefault してから open_external / window.open にルートできる。
    doc.addEventListener("click", onBodyLinkClick, true);
  };

  return (
    <div className={embedded ? "" : "mt-6"}>
      {blockedImages > 0 && (
        <div className="mb-2 flex items-center gap-2 rounded-lg bg-surface-2 px-3 py-1.5 text-[11px] text-fg-muted">
          {showImages ? (
            <>
              <ImageIcon className="size-3.5" />
              リモート画像を表示中
              <button
                onClick={() => setShowImages(false)}
                className="ml-auto text-fg-subtle underline hover:text-fg"
              >
                ブロックに戻す
              </button>
            </>
          ) : (
            <>
              <ImageOff className="size-3.5" />
              プライバシー保護のためリモート画像{blockedImages}件をブロック中
              <button
                onClick={() => setShowImages(true)}
                className="ml-auto text-accent underline hover:opacity-80"
              >
                画像を表示
              </button>
            </>
          )}
        </div>
      )}
      {/* 画像のコピー/保存を本文の“上”（バナー直下）に出す。本文の下に置くと、
          長いメール（メルマガ等）ではスクロールしないと辿り着けず「どこ？」に
          なるため、「画像を表示」を押した直後にここで操作できるようにする。 */}
      {showImages && images.length > 0 && <MailImageActions images={images} />}
      <iframe
        ref={iframeRef}
        srcDoc={srcDoc}
        onLoad={handleLoad}
        sandbox="allow-same-origin"
        title="メール本文"
        className={
          // 本文の地色は iframe 内(srcDoc)で light/dark 切替。枠は token で揃える。
          "w-full rounded-lg border border-border bg-surface"
        }
        style={{ height: 400 }}
      />
      {hasQuote && !highlight?.trim() && (
        <button
          onClick={() => setShowQuote((s) => !s)}
          className="mt-1.5 rounded-md border border-border bg-surface-2 px-2.5 py-1 text-[11px] text-fg-muted hover:border-accent hover:text-accent"
        >
          {showQuote ? "引用（過去のやりとり）を隠す ▴" : "引用（過去のやりとり）を表示 ▾"}
        </button>
      )}
    </div>
  );
}

/** メール本文の画像を列挙し、各画像を［コピー］（クリップボードへPNG）／［保存］
 *  （ファイルへDL）できるようにする。取得は /api/image-proxy 経由（CORS回避）。 */
function MailImageActions({ images }: { images: string[] }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const proxied = (url: string) =>
    `/api/image-proxy?url=${encodeURIComponent(url)}`;

  /** 取得して PNG の Blob にする（クリップボードは image/png が最も通る）。 */
  async function fetchPng(url: string): Promise<Blob> {
    const res = await fetch(proxied(url));
    if (!res.ok) throw new Error(await res.text().catch(() => "取得失敗"));
    const blob = await res.blob();
    if (blob.type === "image/png") return blob;
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return blob;
    ctx.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve) =>
      canvas.toBlob((b) => resolve(b ?? blob), "image/png"),
    );
  }

  async function copyImage(url: string) {
    setErr(null);
    setBusy(url);
    try {
      // WebKit 互換のため ClipboardItem に Promise<Blob> を渡す（gesture内で完結）。
      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": fetchPng(url) }),
      ]);
      setDone(url);
      setTimeout(() => setDone((d) => (d === url ? null : d)), 1500);
    } catch (e) {
      // WebView 等で画像のクリップボード書き込みが許可されない環境がある。
      // その場合は確実な「保存」へ誘導する（原因の生エラーより親切）。
      const denied = e instanceof Error && e.name === "NotAllowedError";
      setErr(
        denied
          ? "この環境では画像のコピーが許可されていません。「保存」でファイルに落としてお使いください。"
          : e instanceof Error
            ? e.message
            : "コピーに失敗しました",
      );
    } finally {
      setBusy(null);
    }
  }

  async function saveImage(url: string) {
    setErr(null);
    setBusy(url);
    try {
      const res = await fetch(proxied(url));
      if (!res.ok) throw new Error(await res.text().catch(() => "取得失敗"));
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objectUrl;
      const ext = (blob.type.split("/")[1] || "img").split("+")[0];
      const base = url.split("/").pop()?.split("?")[0] || "image";
      a.download = /\.[a-z0-9]+$/i.test(base) ? base : `${base}.${ext}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(objectUrl);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "保存に失敗しました");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mt-2">
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-1.5 rounded-md border border-border bg-surface-2 px-2.5 py-1 text-[11px] text-fg-muted hover:border-accent hover:text-accent"
      >
        <ImageIcon className="size-3.5" />
        画像をコピー / 保存（{images.length}）{open ? " ▴" : " ▾"}
      </button>
      {open && (
        <div className="mt-2 flex flex-col gap-1.5">
          {err && <p className="text-[11px] text-high">{err}</p>}
          {images.map((url) => (
            <div
              key={url}
              className="flex items-center gap-2 rounded-lg border border-border bg-surface px-2 py-1.5"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={proxied(url)}
                alt=""
                className="size-10 shrink-0 rounded border border-border object-cover"
              />
              <span className="min-w-0 flex-1 truncate text-[11px] text-fg-subtle">
                {url.split("/").pop()?.split("?")[0] || url}
              </span>
              <button
                onClick={() => copyImage(url)}
                disabled={busy === url}
                className="shrink-0 rounded-md border border-border px-2 py-1 text-[11px] text-fg-muted hover:border-accent hover:text-accent disabled:opacity-50"
              >
                {done === url ? "コピー済み" : busy === url ? "…" : "コピー"}
              </button>
              <button
                onClick={() => saveImage(url)}
                disabled={busy === url}
                className="shrink-0 rounded-md border border-border px-2 py-1 text-[11px] text-fg-muted hover:border-accent hover:text-accent disabled:opacity-50"
              >
                保存
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
