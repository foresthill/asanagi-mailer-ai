"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  Loader2,
  MessageCircle,
  Paperclip,
  Rows3,
  Sparkles,
} from "lucide-react";
import type { Email, Attachment } from "@/lib/types";
import type { ComposeAI, ComposeKind } from "./compose";
import { ReplyButton, AiReplyButton } from "./ReplyButtons";
import { cn } from "@/lib/utils";
import {
  avatarColor,
  displayName,
  fullTime,
  htmlToText,
  initials,
} from "./helpers";
import { useI18n } from "@/lib/i18n";
import { ConversationBubbles } from "./ConversationBubbles";
import { QuotedText, segmentReply } from "./QuotedText";
import { SelectableText } from "./SelectableText";
import { AttachmentList } from "./AttachmentList";
import { HtmlMailView } from "./HtmlMailView";
import { RecipientCopyMenu } from "./RecipientCopyMenu";

/**
 * Thread rendering, oldest first, with two display modes:
 *  - cards: collapsible message cards (latest + opened start expanded)
 *  - chat:  LINE-style bubbles (own messages right) via ConversationBubbles
 * The choice is a personal preference, so it persists across emails and
 * sessions (localStorage) — default is the classic mailer card view.
 */
/** Shape returned by /api/ai/thread-digest (kept local to avoid importing a
 *  server route into a client component). */
interface ThreadDigest {
  summary: string;
  decisions: string[];
  open: string[];
  nextActions: string[];
  keyDates: string[];
  participants: string[];
}

const VIEW_PREF_KEY = "asanagi:thread-view";

type ViewMode = "cards" | "chat";

function loadViewPref(): ViewMode {
  if (typeof window === "undefined") return "cards";
  return localStorage.getItem(VIEW_PREF_KEY) === "chat" ? "chat" : "cards";
}

/** Full To/Cc/Bcc with addresses, for the recipient line's hover tooltip. */
function recipientTitle(m: Email): string {
  const fmt = (list?: { name?: string; email: string }[]) =>
    (list ?? [])
      .map((a) => (a.name ? `${a.name} <${a.email}>` : a.email))
      .join(", ");
  return [
    `To: ${fmt(m.to)}`,
    m.cc?.length ? `Cc: ${fmt(m.cc)}` : "",
    m.bcc?.length ? `Bcc: ${fmt(m.bcc)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function ThreadView({
  messages,
  selectedId,
  onOpen,
  onReplyMessage,
  anchorHtml,
  anchorAttachments,
  highlight,
  expandId,
  expandNonce,
}: {
  messages: Email[];
  selectedId: string;
  /** Rail-jump request from the reader: expand this message's card. */
  expandId?: string;
  /** Bumps per rail click so repeat clicks on the same message re-fire. */
  expandNonce?: number;
  /** Re-anchor the reader to this message (open it as the current email). */
  onOpen?: (id: string) => void;
  /** Reply/forward to THIS specific message (per-message action buttons). */
  onReplyMessage?: (id: string, kind: ComposeKind, mode: ComposeAI) => void;
  /** The anchor message's already-loaded rich body / attachments (the reader
   *  fetched them), so its card renders instantly without a second round-trip. */
  anchorHtml?: string;
  anchorAttachments?: Attachment[];
  /** Search query to highlight in plain-text card bodies (search mode only). */
  highlight?: string;
}) {
  const { locale, t } = useI18n();
  const lastId = messages[messages.length - 1]?.id;
  const [view, setView] = useState<ViewMode>(loadViewPref);
  const [open, setOpen] = useState<Set<string>>(
    () => new Set([selectedId, lastId].filter(Boolean) as string[]),
  );
  // Thread messages come from the cache without attachment metadata (only a
  // hasAttachment flag), so fetch a message's attachments on demand when it is
  // expanded — lets you dig up files from older messages without leaving the
  // thread. Deduped via a ref so each message is fetched at most once.
  // On expand, fetch the full message (html with inline images resolved +
  // attachment metadata) so cards render the same rich HTML as the single-mail
  // reader — quotes indent, inline images show, and attachments are reachable.
  const [fullMap, setFullMap] = useState<
    Record<string, { html?: string; attachments: Attachment[] }>
  >({});
  const [loading, setLoading] = useState<Set<string>>(new Set());
  // Per-message "copied" flash (keyed by message id, so only the card you
  // copied shows the ✓ — not every card at once).
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const fetchedRef = useRef<Set<string>>(new Set());
  const loadFull = useCallback((id: string) => {
    if (fetchedRef.current.has(id)) return;
    fetchedRef.current.add(id);
    setLoading((s) => new Set(s).add(id));
    fetch(`/api/emails/${encodeURIComponent(id)}`)
      .then((r) => r.json())
      .then((d) =>
        setFullMap((prev) => ({
          ...prev,
          [id]: {
            html: d?.email?.html,
            attachments: d?.email?.attachments ?? [],
          },
        })),
      )
      .catch(() => {
        /* best-effort — fall back to the cached plain-text body */
      })
      .finally(() =>
        setLoading((s) => {
          const n = new Set(s);
          n.delete(id);
          return n;
        }),
      );
  }, []);
  useEffect(() => {
    for (const m of messages) if (open.has(m.id)) loadFull(m.id);
  }, [open, messages, loadFull]);
  // Copy this one message's body — new text only (quoted history dropped),
  // HTML flattened to plain text, blank runs collapsed. Same rules as the
  // single-mail reader's 本文コピー, applied per card.
  const copyMessage = useCallback(async (m: Email, html?: string) => {
    const plain =
      html || /<\/?[a-z][^>]*>/i.test(m.body)
        ? htmlToText(html || m.body)
        : m.body;
    const head = segmentReply(plain)
      .filter((s) => s.kind === "text")
      .map((s) => s.body)
      .join("\n\n");
    const text = (head.trim() || plain)
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t　]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(m.id);
      setTimeout(() => setCopiedId((c) => (c === m.id ? null : c)), 1500);
    } catch {
      /* clipboard unavailable — ignore */
    }
  }, []);
  // Long threads (10–20 messages) make the opened message (amber) require a lot
  // of scrolling. On open, scroll that message into view automatically.
  const currentRef = useRef<HTMLDivElement>(null);
  // Auto-scroll to the opened message on open. The thread arrives in two waves
  // (cache paint → server-side thread() lands, adding older messages ABOVE the
  // anchor), so a single "scroll once" would land on the anchor and then get
  // pushed away by the late load — you end up somewhere random (検索から開くと
  // 変な位置に着地する問題). Instead we re-anchor whenever the message count
  // changes, and stop as soon as the user scrolls, so digging up through the
  // history isn't yanked back (ばーっと過去を遡れる).
  const userScrolled = useRef(false);
  // 開いたメッセージへの「位置合わせ」が済むまで true→false。長いスレッドは
  // アンカー確定まで数秒かかり、その間は最古メッセージが先頭に見えて紛らわしい
  // ので、確定するまで小さな「移動中…」インジケータを出す（下の cards 描画）。
  const [settled, setSettled] = useState(true);
  useEffect(() => {
    userScrolled.current = false; // a new mail = a fresh auto-anchor
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional: a newly opened mail must show the 移動中 indicator until re-anchored
    setSettled(false);
  }, [selectedId]);
  useEffect(() => {
    const mark = () => {
      userScrolled.current = true;
      setSettled(true); // ユーザー操作で位置合わせ完了扱い（遡りを邪魔しない）
    };
    // Genuine gestures only — programmatic scrollIntoView fires none of these,
    // so the auto-anchor never cancels itself.
    window.addEventListener("wheel", mark, { passive: true });
    window.addEventListener("touchmove", mark, { passive: true });
    return () => {
      window.removeEventListener("wheel", mark);
      window.removeEventListener("touchmove", mark);
    };
  }, []);
  // クリックした（検索結果などから開いた）メッセージは常に展開する。ThreadView は
  // メール切替で再マウントされず open の初期化が走らないため、selectedId が変わる
  // たびに必ず開く（＝最新の自分の返信ではなく、クリックしたメールが開いて出る）。
  useEffect(() => {
    if (!selectedId) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- guarded (no-op if already open)
    setOpen((prev) => {
      if (prev.has(selectedId)) return prev;
      const next = new Set(prev);
      next.add(selectedId);
      return next;
    });
  }, [selectedId]);
  useEffect(() => {
    if (view !== "cards" || !selectedId) return;
    if (userScrolled.current) {
      setSettled(true);
      return;
    }
    // Re-anchor in several passes, not once. A long thread (e.g. 60通) can't
    // mount+lay out its cards within a single 60ms tick, and lazy bodies/images
    // keep shifting layout afterwards — a one-shot scroll lands early then drifts
    // away, so the opened message is lost near the top. Each pass is an instant
    // jump ("ピッと"), and every pass is skipped the moment the user actually
    // scrolls (wheel/touch) — so digging up through history is never yanked back.
    // We mark "settled" once the anchor's position stops moving between passes
    // (layout stable) — so the 移動中 indicator clears as soon as it's really
    // anchored, instantly on short threads and after the drift stops on long ones.
    let lastTop = NaN;
    const anchor = () => {
      if (userScrolled.current) {
        setSettled(true);
        return;
      }
      const el = currentRef.current;
      if (!el) return;
      el.scrollIntoView({ block: "start", behavior: "auto" });
      const top = Math.round(el.getBoundingClientRect().top);
      if (Math.abs(top - lastTop) <= 2) setSettled(true);
      lastTop = top;
    };
    const timers = [60, 200, 450, 900, 1500, 2400].map((d) =>
      setTimeout(anchor, d),
    );
    // Safety: never leave the indicator up forever, even if measurement is odd.
    const done = setTimeout(() => setSettled(true), 2500);
    return () => {
      timers.forEach(clearTimeout);
      clearTimeout(done);
    };
  }, [selectedId, messages.length, view]);

  const changeView = (v: ViewMode) => {
    setView(v);
    try {
      localStorage.setItem(VIEW_PREF_KEY, v);
    } catch {
      /* private mode etc. — preference just won't stick */
    }
  };

  // The outline rail lives in the reader's left gutter (EmailReader). When a
  // rail item is clicked it asks us to expand that message's card so the reader
  // can scroll to it. expandNonce bumps each request so repeat clicks re-fire.
  useEffect(() => {
    if (!expandId) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- guarded (no-op if already open)
    setOpen((prev) =>
      prev.has(expandId) ? prev : new Set(prev).add(expandId),
    );
  }, [expandId, expandNonce]);

  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // 経緯ダイジェスト（AI要約）— クリック時だけ実行（自動生成しない＝勝手に課金しない）。
  const [digest, setDigest] = useState<ThreadDigest | null>(null);
  const [digesting, setDigesting] = useState(false);
  const [digestError, setDigestError] = useState<string | null>(null);
  const runDigest = async () => {
    setDigesting(true);
    setDigestError(null);
    try {
      const res = await fetch("/api/ai/thread-digest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages, locale }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "要約に失敗しました");
      setDigest(data.digest as ThreadDigest);
    } catch (e) {
      setDigestError(e instanceof Error ? e.message : "要約に失敗しました");
    } finally {
      setDigesting(false);
    }
  };

  const digestSection = messages.length > 1 && (
    <div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {!digest && (
          <button
            onClick={runDigest}
            disabled={digesting}
            title="この会話の経緯をAIが要約（本文はPIIマスクして送信）"
            className="flex items-center gap-1.5 rounded-lg border border-accent/40 bg-accent-soft px-3 py-1.5 text-xs font-medium text-accent transition hover:opacity-90 disabled:opacity-60"
          >
            {digesting ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Sparkles className="size-3.5" />
            )}
            {digesting ? "経緯を要約中…" : "この会話の経緯を要約"}
          </button>
        )}
        {/* スレッド全体の参加者（全メッセージの From+To+CC の和集合・重複除去は
            メニュー側）。1件ずつ／全員まとめて、どちらもここから取れる。 */}
        <RecipientCopyMenu
          people={messages.flatMap((m) => [m.from, ...m.to, ...(m.cc ?? [])])}
          label="会話全体の宛先をコピー"
        />
      </div>
      {digestError && <p className="mt-1 text-xs text-high">{digestError}</p>}
      {digest && (
        <div className="rounded-xl border border-border bg-surface p-4 shadow-[var(--shadow)]">
          <div className="mb-2 flex items-center gap-1.5">
            <Sparkles className="size-4 text-accent" />
            <span className="text-sm font-semibold">経緯ダイジェスト</span>
            <button
              onClick={runDigest}
              disabled={digesting}
              className="ml-auto text-[11px] text-fg-subtle hover:text-fg disabled:opacity-60"
            >
              {digesting ? "…" : "再生成"}
            </button>
            <button
              onClick={() => setDigest(null)}
              className="text-[11px] text-fg-subtle hover:text-fg"
            >
              閉じる
            </button>
          </div>
          {digest.summary && (
            <p className="whitespace-pre-wrap text-sm leading-6 text-fg/90">
              {digest.summary}
            </p>
          )}
          <DigestList label="決定事項" items={digest.decisions} />
          <DigestList label="未決・宿題" items={digest.open} />
          <DigestList label="次アクション" items={digest.nextActions} />
          <DigestList label="キー日付" items={digest.keyDates} />
          <DigestList label="登場人物" items={digest.participants} />
          <p className="mt-3 text-[10px] text-fg-subtle">
            AIが会話を要約（PIIはマスクして送信）。重要な点は原文でご確認ください。
          </p>
        </div>
      )}
    </div>
  );

  const switcher = (
    <div className="flex items-center gap-1">
      <span className="mr-1 text-xs text-fg-subtle">
        {messages.length}通の会話
      </span>
      <ModeButton
        icon={Rows3}
        label="カード"
        active={view === "cards"}
        onClick={() => changeView("cards")}
      />
      <ModeButton
        icon={MessageCircle}
        label="会話"
        active={view === "chat"}
        onClick={() => changeView("chat")}
      />
    </div>
  );

  // Pin the mode switcher: in a long thread the reader auto-scrolls down to the
  // opened message, so a top-anchored toolbar would be buried far above. Sticky
  // keeps カード/会話 reachable while reading anywhere. Opaque bg + bottom border
  // so cards scroll cleanly UNDER it (translucent bg made it look overlapping).
  const switcherBar = (
    <div className="sticky top-0 z-20 mb-1 flex justify-end border-b border-border bg-bg py-2">
      {switcher}
    </div>
  );

  if (view === "chat") {
    return (
      <div className="mt-6 flex flex-col gap-3">
        {switcherBar}
        {digestSection}
        <ConversationBubbles messages={messages} selectedId={selectedId} />
      </div>
    );
  }

  return (
    <div className="mt-6 flex flex-col gap-3">
      {switcherBar}
      {/* 開いたメッセージへ位置合わせ中の表示（長いスレッドのみ・500ms遅延で
          フェードイン＝短いスレッドでは一瞬で確定するので出ない）。最古が先頭に
          見えて「？」となるのを防ぐ。ユーザーが自分でスクロールした時点で消える。 */}
      {!settled && (
        <div
          className="pointer-events-none sticky top-12 z-10 flex animate-in justify-center fade-in"
          style={{ animationDelay: "500ms", animationFillMode: "both" }}
        >
          <span className="flex items-center gap-1.5 rounded-full border border-border bg-surface/95 px-3 py-1 text-[11px] text-fg-muted shadow-sm backdrop-blur">
            <Loader2 className="size-3 animate-spin" />
            {t("thread.anchoring")}
          </span>
        </div>
      )}
      {digestSection}
      <div className="flex flex-col gap-3">
        {messages.map((m) => {
          const name = displayName(m.from);
          const expanded = open.has(m.id);
          // The message the user opened from the list — subtle amber tint so
          // it's findable inside a long conversation.
          const current = m.id === selectedId;
          // Effective rich data: the on-demand fetch, or — for the anchor — the
          // reader's already-loaded body/attachments so it shows instantly.
          const full =
            fullMap[m.id] ??
            (current
              ? { html: anchorHtml, attachments: anchorAttachments ?? [] }
              : undefined);
          return (
            <div
              key={m.id}
              id={`thread-msg-${m.id}`}
              ref={current ? currentRef : undefined}
              className={cn(
                "rounded-xl border transition-colors scroll-mt-4",
                current
                  ? "border-amber-300/70 bg-amber-50/60 dark:border-amber-300/30 dark:bg-amber-400/10"
                  : m.state === "sent"
                    ? // 自分の送信は accent 寄りに色付け（一目で自分の発言と分かる）
                      "border-accent/40 bg-accent-soft/50"
                    : "border-border bg-surface",
                expanded || current ? "" : "hover:border-accent/40",
              )}
            >
              <div className="flex w-full items-center gap-2 px-4 py-3">
                <button
                  onClick={() => toggle(m.id)}
                  className="flex min-w-0 flex-1 items-center gap-3 text-left"
                >
                  <div
                    className="grid size-8 shrink-0 place-items-center rounded-full text-xs font-semibold text-white"
                    style={{ background: avatarColor(m.from.email) }}
                  >
                    {initials(m.from)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">
                        {name}
                      </span>
                      {m.state === "sent" && (
                        <span className="rounded-md bg-accent-soft px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                          自分
                        </span>
                      )}
                      {/* この会話にアーカイブ済み/ゴミ箱のメールも混在して出す
                          （受信トレイに無いだけで会話の一部）。どの通がどの状態か
                          一目で分かるようにバッジで示す。 */}
                      {m.state === "archived" && (
                        <span
                          title="アーカイブ済み（受信トレイには表示されません）"
                          className="shrink-0 rounded-md border border-border px-1.5 py-0.5 text-[10px] font-semibold text-fg-subtle"
                        >
                          アーカイブ済み
                        </span>
                      )}
                      {m.state === "trashed" && (
                        <span
                          title="ゴミ箱にあります"
                          className="shrink-0 rounded-md border border-border px-1.5 py-0.5 text-[10px] font-semibold text-high"
                        >
                          ゴミ箱
                        </span>
                      )}
                    </span>
                    {m.to.length > 0 && (
                      <span
                        title={recipientTitle(m)}
                        className={cn(
                          "block text-xs text-fg-subtle",
                          // Open the card → recipients expand with the body (one click).
                          expanded
                            ? "whitespace-normal break-words"
                            : "truncate",
                        )}
                      >
                        宛先: {m.to.map((a) => a.name || a.email).join("、")}
                        {m.cc?.length
                          ? `（CC: ${m.cc.map((a) => a.name || a.email).join("、")}）`
                          : ""}
                      </span>
                    )}
                    {!expanded && (
                      <p className="truncate text-xs text-fg-subtle">
                        {m.snippet}
                      </p>
                    )}
                  </div>
                </button>
                {/* 📎 → download bubble right here (no scrolling up to the top). */}
                {/* Attachment indicator → expand the card so the files show
                  inline (in-thread, not a detached popover). */}
                {m.hasAttachment && (
                  <button
                    onClick={() => setOpen((prev) => new Set(prev).add(m.id))}
                    title="添付ファイル（展開して表示）"
                    aria-label="添付ファイルを表示"
                    className="grid size-7 shrink-0 place-items-center rounded-md text-fg-subtle transition-colors hover:bg-surface-2 hover:text-fg"
                  >
                    <Paperclip className="size-4" />
                  </button>
                )}
                <button
                  onClick={() => toggle(m.id)}
                  className="flex shrink-0 items-center gap-1"
                >
                  <span className="text-xs text-fg-subtle">
                    {fullTime(m.date, locale)}
                  </span>
                  <ChevronDown
                    className={cn(
                      "size-4 text-fg-subtle transition-transform",
                      expanded && "rotate-180",
                    )}
                  />
                </button>
              </div>
              {expanded && (
                <div className="rounded-b-xl border-t border-border bg-surface px-4 py-4">
                  {/* 宛先コピー（この1通の From+To+CC）。カードのヘッダは <button>
                      なので、ボタン内 <button> を避けるため展開ボディ側に置く。 */}
                  {(m.to.length > 0 || (m.cc?.length ?? 0) > 0) && (
                    <div className="mb-3">
                      <RecipientCopyMenu
                        people={[m.from, ...m.to, ...(m.cc ?? [])]}
                      />
                    </div>
                  )}
                  {/* Per-message actions: same split buttons as the reader bar
                    (返信/AIで返信＋メニューに 全員に返信/AIで全員に返信/転送) so
                    it's clear which mail you're answering — no scrolling up.
                    本文コピーは常時表示（この1通だけをスクロールせずコピー）。 */}
                  <div className="mb-3 flex flex-wrap items-center gap-2">
                    {onReplyMessage && (
                      <>
                        <ReplyButton
                          onReply={(kind, mode) =>
                            onReplyMessage(m.id, kind, mode)
                          }
                        />
                        <AiReplyButton
                          onReply={(kind, mode) =>
                            onReplyMessage(m.id, kind, mode)
                          }
                        />
                      </>
                    )}
                    <div className="ml-auto flex items-center gap-2">
                      <button
                        onClick={() => copyMessage(m, full?.html)}
                        title="本文をコピー（引用部分は除く）"
                        className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-fg-muted transition-colors hover:border-accent hover:text-accent"
                      >
                        {copiedId === m.id ? (
                          <>
                            <Check className="size-3" />
                            コピーしました
                          </>
                        ) : (
                          <>
                            <Copy className="size-3" />
                            コピー
                          </>
                        )}
                      </button>
                      {onOpen && m.id !== selectedId && (
                        <button
                          onClick={() => onOpen(m.id)}
                          title="このメールをリーダーで開く（重要学習などに使えます）"
                          className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-fg-muted transition-colors hover:border-accent hover:text-accent"
                        >
                          このメールを開く
                          <ArrowUpRight className="size-3" />
                        </button>
                      )}
                    </div>
                  </div>
                  {/* Each message's attachments render inline in its own card —
                    including the anchor — so the whole thread is consistent.
                    Gate on the actually-fetched list, not the cached
                    hasAttachment flag (which can be stale and hide real files). */}
                  {full?.attachments?.length ? (
                    <AttachmentList
                      emailId={m.id}
                      attachments={full.attachments}
                      subject={m.subject}
                    />
                  ) : m.hasAttachment ? (
                    <div className="mt-3 flex items-center gap-2 rounded-xl border border-border bg-surface px-3.5 py-2.5 text-xs text-fg-muted">
                      <Loader2 className="size-3.5 animate-spin" />
                      添付ファイルを読み込み中…
                    </div>
                  ) : null}
                  {/* Body: rich HTML (indented quotes + inline images) once loaded;
                    plain text fallback while fetching or when there's no HTML. */}
                  {full?.html ? (
                    <HtmlMailView
                      html={full.html}
                      embedded
                      highlight={highlight}
                    />
                  ) : loading.has(m.id) && !m.body ? (
                    <p className="flex items-center gap-1.5 text-xs text-fg-subtle">
                      <Loader2 className="size-3.5 animate-spin" /> 読み込み中…
                    </p>
                  ) : (
                    <SelectableText className="whitespace-pre-wrap text-[15px] leading-7 text-fg/90">
                      <QuotedText text={m.body} highlight={highlight} />
                    </SelectableText>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** A labelled bullet list in the digest card; renders nothing when empty. */
function DigestList({ label, items }: { label: string; items: string[] }) {
  if (!items?.length) return null;
  return (
    <div className="mt-2.5">
      <p className="text-[11px] font-semibold text-fg-muted">{label}</p>
      <ul className="mt-0.5 flex flex-col gap-0.5">
        {items.map((it, i) => (
          <li key={i} className="flex gap-1.5 text-[13px] text-fg/90">
            <span className="text-accent">・</span>
            <span className="min-w-0">{it}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ModeButton({
  icon: Icon,
  label,
  active,
  onClick,
}: {
  icon: typeof Rows3;
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-colors",
        active
          ? "border-accent bg-accent-soft text-accent"
          : "border-border text-fg-muted hover:text-fg",
      )}
    >
      <Icon className="size-3" />
      {label}
    </button>
  );
}
