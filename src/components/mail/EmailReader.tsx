"use client";

import { useEffect, useRef, useState } from "react";
import DOMPurify from "dompurify";
import {
  Archive,
  BookText,
  Trash2,
  Mail,
  ListFilter,
  RotateCcw,
  Loader2,
  Star,
  Maximize2,
  Minimize2,
  ZoomIn,
  ZoomOut,
  Copy,
  Check,
  List,
  PenLine,
  ShieldAlert,
  Square,
  SquareCheck,
  Flag,
  Send,
  ChevronDown,
  MessagesSquare,
  Sparkles,
  FolderKanban,
  Paperclip,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type {
  Email,
  FolderView,
  Importance,
  OpWorkPackage,
  SavedDraft,
  ContactLabel,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { useI18n } from "@/lib/i18n";
import { useDateAnnotators } from "@/lib/datefmt-prefs";
import { annotate } from "@/lib/datefmt/annotator";
import {
  avatarColor,
  displayName,
  fullTime,
  htmlToText,
  initials,
} from "./helpers";
import { ThreadView } from "./ThreadView";
import { RecipientCopyMenu } from "./RecipientCopyMenu";
import { ThreadOutlineRail } from "./ThreadOutlineRail";
import { QuotedText, segmentReply } from "./QuotedText";
import { SelectableText } from "./SelectableText";
import { ReaderMeta } from "./ReaderMeta";
import { BodyViewBar } from "./BodyViewBar";
import { ReaderAiPanel } from "./ReaderAiPanel";
import { AttachmentList } from "./AttachmentList";
import { HtmlMailView } from "./HtmlMailView";
import { ReplyButton, AiReplyButton } from "./ReplyButtons";
import { TargetMenu } from "./TargetMenu";
import type { ComposeAI, ComposeKind } from "./compose";

export function EmailReader({
  email,
  thread,
  folder,
  classifying,
  onArchive,
  onTrash,
  onRestore,
  onReply,
  onReplyMessage,
  onToggleStar,
  onMarkUnread,
  onCreateRule,
  senderLabel,
  onImportanceFeedback,
  onReportSpam,
  onMarkSafe,
  isTodo,
  onToggleTodo,
  isThreadTodo,
  isMessageTodo,
  onToggleMessageTodo,
  issueTargets,
  openProjectLink,
  onNoteSaved,
  onOpenMessage,
  highlight,
  draft,
  onResumeDraft,
  horizontal,
  hasNote,
  onAddTodoDue,
  onSaveToObsidian,
  loading,
  onReloadAttachments,
}: {
  email: Email | null;
  /** 本文を再取得中（キャッシュ→ライブの差し替え待ち）。旧本文は出したまま上端に
   *  不定長バーを出し、「更新されない」ように見える問題を解消する。 */
  loading?: boolean;
  /** Conversation containing the email (oldest first); null while loading. */
  thread: Email[] | null;
  folder: FolderView;
  classifying: boolean;
  onArchive: () => void;
  onTrash: () => void;
  onRestore: () => void;
  onReply: (kind: ComposeKind, mode: ComposeAI) => void;
  /** Reply/forward to a SPECIFIC thread message (per-message action buttons). */
  onReplyMessage?: (id: string, kind: ComposeKind, mode: ComposeAI) => void;
  onToggleStar: () => void;
  /** Mark this (already-read) mail back to unread. */
  onMarkUnread?: () => void;
  /** 「このメールからルールを作成」— 差出人ドメインを初期条件にルール画面を開く。 */
  onCreateRule?: () => void;
  /** Correspondent's label (重要取引先/迷惑) for the header badge. */
  senderLabel?: ContactLabel;
  onImportanceFeedback: (importance: Importance) => void;
  /** Report as spam/phishing → learn the sender + move to trash. */
  onReportSpam?: () => void;
  /** 「問題無し」: 誤検知を打ち消して安全な差出人として学習（警告を消す）。 */
  onMarkSafe?: () => void;
  /** このメールが TODO（会話 or この1通）として登録済みか（ボタンの点灯用）。 */
  isTodo?: boolean;
  /** 既定の「あとで」トグル＝会話（スレッド）単位。 */
  onToggleTodo?: () => void;
  /** この会話（スレッド）が TODO 登録済みか。 */
  isThreadTodo?: boolean;
  /** この1通だけが TODO 登録済みか。 */
  isMessageTodo?: boolean;
  /** 「この1通だけ」トグル。スレッドがある時だけ渡る（無ければ副選択肢を出さない）。 */
  onToggleMessageTodo?: () => void;
  /** 起票（work package / issue 作成）連携の宛先（OpenProject / devlog 等・設定済みのみ）。
   *  1件なら直接起票、複数なら小メニューで宛先選択。空なら起票ボタンを出さない。 */
  issueTargets?: {
    id: string;
    label: string;
    icon?: LucideIcon;
    onSend: (email: Email) => void;
  }[];
  /** このメール/スレッドに紐づく OpenProject の WP（起票先の“今の状態”）。あれば
   *  本文ヘッダに「OpenProject #123 · 進行中 · 期限 11/10」チップを出す（双方向）。 */
  openProjectLink?: OpWorkPackage | null;
  /** A private note was saved/cleared → refresh the list 📝 indicator. */
  onNoteSaved?: () => void;
  /** Re-anchor the reader to a thread message (open it as the current email). */
  onOpenMessage?: (id: string) => void;
  /** Search query to highlight in the plain-text body — set only when the
   *  email was opened from search results. */
  highlight?: string;
  /** A saved draft for THIS conversation (surfaced as「続きを書く」). */
  draft?: SavedDraft;
  /** Resume that draft in the composer. */
  onResumeDraft?: (d: SavedDraft) => void;
  /** 上下表示（本文が全幅）か。左右表示（本文が半分幅）では文書アウトラインが
   *  窮屈なので、全幅のとき（上下／全画面）だけ出す。 */
  horizontal?: boolean;
  /** この端末にメモが保存済みか（付帯チップの目印用）。 */
  hasNote?: boolean;
  /** 会議カードの「TODOに追加（期限付き）」。期限は会議開始 ISO。 */
  onAddTodoDue?: (dueIso: string) => void;
  /** このメールを Obsidian vault に Markdown ノートとして保存（連携が設定済みのときだけ渡る）。 */
  onSaveToObsidian?: (email: Email) => void;
  /** 添付メタの再取得（ライブ取得が失敗/タイムアウトしてキャッシュ版＝添付なしに
   *  フォールバックした時の「再読み込み」用）。この1通を取り直す。 */
  onReloadAttachments?: () => void;
}) {
  const { t, locale } = useI18n();
  const dateAnnotators = useDateAnnotators();
  // Session-sticky preference: rich HTML (default) vs plain text.
  const [textMode, setTextMode] = useState(false);
  // 全画面（画面共有向け）＋本文の文字サイズ拡大。
  const [fullscreen, setFullscreen] = useState(false);
  const [zoom, setZoom] = useState(1);
  // 読む時のAIパネル（要約・質問・翻訳）。メールを変えたら畳む。
  const [aiOpen, setAiOpen] = useState(false);
  const zoomOut = () =>
    setZoom((z) => Math.max(0.8, Math.round((z - 0.1) * 10) / 10));
  const zoomIn = () =>
    setZoom((z) => Math.min(2.5, Math.round((z + 0.1) * 10) / 10));
  const [copied, setCopied] = useState(false);

  // Outline rail (document-style TOC) in the LEFT gutter — show/hide toggle in
  // the toolbar (a separate axis from カード/会話), persisted. Default ON.
  const [showTree, setShowTree] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    try {
      return localStorage.getItem("asanagi:thread-rail") !== "0";
    } catch {
      return true;
    }
  });
  const toggleTree = () =>
    setShowTree((v) => {
      const nv = !v;
      try {
        localStorage.setItem("asanagi:thread-rail", nv ? "1" : "0");
      } catch {
        /* private mode — preference just won't stick */
      }
      return nv;
    });
  const isThread = !!thread && thread.length > 1;
  // 文書アウトライン（左ガター）は本文が全幅のときだけ出す。左右表示（本文が
  // 半分幅）では列を奪って極小になるため、上下表示 or 全画面のときのみ許可。
  const outlineAllowed = isThread && (horizontal || fullscreen);
  // Scroll-spy: which conversation card is at the top of the reader (現在地),
  // so the rail highlights it as you scroll. Also drives the rail's jump target.
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [activeMsgId, setActiveMsgId] = useState<string>("");
  // Rail-jump signal → ThreadView expands this message's card; we then scroll.
  const [expand, setExpand] = useState<{ id: string; n: number }>({
    id: "",
    n: 0,
  });
  const jumpToMsg = (id: string) => {
    setActiveMsgId(id);
    setExpand((e) => ({ id, n: e.n + 1 }));
    setTimeout(() => {
      document
        .getElementById(`thread-msg-${id}`)
        ?.scrollIntoView({ block: "start", behavior: "auto" });
    }, 50);
  };
  // 別メールを開いたら本文スクロールを必ず先頭へ戻す。前のメールの位置が残って
  // 「クリックしたのに違うところが表示される」のを防ぐ＝頭からスパッと出る。
  // ただし複数通スレッドでは ThreadView が「開いたメッセージ」へ自動アンカーする
  // （その役割を持つ）。ここで強制的に top:0 へ戻すと両者が競合し、同じスレッドの
  // 別メールをタブで切替えた瞬間に一旦スレッド先頭（＝最新＝検索結果のメール）が
  // 出てしまう。スレッド表示のときは ThreadView に任せ、ここでは触らない。
  useEffect(() => {
    if (thread && thread.length > 1) return;
    scrollerRef.current?.scrollTo({ top: 0 });
  }, [email?.id, thread]);
  // AIパネルは開いたままメールを跨いで追従する（パネル側が email ごとに保存済み
  // 出力を読み込む）。閉じるのはユーザーの×操作のみ。
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !thread || thread.length <= 1) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const refY = scroller.getBoundingClientRect().top + 96;
      let best = "";
      let bestTop = -Infinity;
      for (const m of thread) {
        const el = document.getElementById(`thread-msg-${m.id}`);
        if (!el) continue;
        const top = el.getBoundingClientRect().top;
        if (top <= refY && top > bestTop) {
          bestTop = top;
          best = m.id;
        }
      }
      if (best) setActiveMsgId(best);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    onScroll(); // deferred initial pass (avoids a synchronous set-state-in-effect)
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [thread]);

  // Esc で全画面を解除。
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen]);

  if (!email) {
    return (
      <div className="grid flex-1 place-items-center bg-bg">
        <div className="flex flex-col items-center gap-3 text-fg-subtle">
          <Mail className="size-10 opacity-40" />
          <p className="text-sm">{t("reader.empty")}</p>
        </div>
      </div>
    );
  }

  // Reply opens the composer (rendered outside this overlay), so leave
  // fullscreen first or it would be hidden behind the fixed reader.
  const replyAndExitFullscreen = (kind: ComposeKind, mode: ComposeAI) => {
    setFullscreen(false);
    onReply(kind, mode);
  };

  // 全文コピー: HTMLメールは「画像・書式込み」で（text/html）、貼り付け先が
  // リッチなら画像つきで入る。プレーン貼り付け用に text/plain も同梱（本文テキスト。
  // 引用履歴は除き、余分な空行は畳む）。HTMLが無いメールはテキストのみ。
  const copyBody = async () => {
    // --- text/plain フォールバック（従来どおり：本文テキスト・引用除外・整形）---
    const plain =
      email.html || /<\/?[a-z][^>]*>/i.test(email.body)
        ? htmlToText(email.html || email.body)
        : email.body;
    const head = segmentReply(plain)
      .filter((s) => s.kind === "text")
      .map((s) => s.body)
      .join("\n\n");
    const text = (head.trim() || plain)
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t 　]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    // --- text/html（画像込みの全文）---。リモート画像の src は残す（貼り付け先が
    // 読み込む＝画像つきで入る）。script/フォーム等は DOMPurify で除去。
    const richHtml = email.html
      ? DOMPurify.sanitize(email.html, {
          USE_PROFILES: { html: true },
          FORBID_TAGS: ["form", "input", "button"],
        })
      : null;
    const canRich =
      !!richHtml &&
      typeof ClipboardItem !== "undefined" &&
      typeof navigator.clipboard?.write === "function";
    try {
      if (canRich) {
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/html": new Blob([richHtml!], { type: "text/html" }),
            "text/plain": new Blob([text], { type: "text/plain" }),
          }),
        ]);
      } else {
        await navigator.clipboard.writeText(text);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // リッチ書き込みが拒否された等 → テキストだけでも必ず試す。
      try {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      } catch {
        /* clipboard unavailable — ignore */
      }
    }
  };

  const name = displayName(email.from);

  return (
    <div
      className={cn(
        "flex flex-col overflow-hidden bg-bg",
        fullscreen ? "fixed inset-0 z-50" : "flex-1",
      )}
    >
      {/* 本文再取得中の不定長バー（旧本文は出したまま・「更新中」を示す）。 */}
      {loading && (
        <div
          className="h-0.5 w-full shrink-0 overflow-hidden bg-accent-soft"
          role="progressbar"
          aria-label={t("reader.loading")}
        >
          <div className="h-full w-1/3 bg-accent animate-[reader-indeterminate_1.1s_ease-in-out_infinite]" />
        </div>
      )}
      {/* Action bar — concept: one accent primary (返信), quiet icon-only
          secondaries grouped by meaning (①仕分け ｜ ②表示 … 右 ③返信)。
          狭い本文幅（左右表示）では折り返して全部に手が届くようにする。 */}
      <div className="flex flex-wrap items-center gap-x-0.5 gap-y-1.5 border-b border-border bg-surface px-4 py-2">
        {/* ① 仕分け */}
        <IconBtn
          icon={Star}
          title={email.starred ? t("row.star.off") : t("row.star.on")}
          onClick={onToggleStar}
          active={email.starred}
          tone="star"
        />
        {onToggleTodo && (
          <TodoControl
            isTodo={!!isTodo}
            isThreadTodo={!!isThreadTodo}
            isMessageTodo={!!isMessageTodo}
            onToggleThread={onToggleTodo}
            onToggleMessage={onToggleMessageTodo}
          />
        )}
        {issueTargets && issueTargets.length > 0 && (
          <TargetMenu
            variant="toolbar"
            summaryIcon={Send}
            summaryLabel={t("issue.send")}
            targets={issueTargets.map((tg) => ({
              id: tg.id,
              label: tg.label,
              icon: tg.icon ?? Send,
              active: false,
              onSelect: () => tg.onSend(email),
            }))}
          />
        )}
        {onSaveToObsidian && (
          <IconBtn
            icon={BookText}
            title={t("obsidian.save")}
            onClick={() => onSaveToObsidian(email)}
          />
        )}
        {folder !== "archived" && folder !== "sent" && (
          <IconBtn
            icon={Archive}
            title={t("action.archive")}
            onClick={onArchive}
          />
        )}
        {/* アーカイブ/迷惑メール中は「受信箱に戻す」を出す（誤検知の救済）。
            ゴミ箱側は下の trash 分岐で復元ボタンを出す。 */}
        {(folder === "archived" || folder === "junk") && (
          <IconBtn
            icon={RotateCcw}
            title={t("reader.restore")}
            onClick={onRestore}
          />
        )}
        {/* 未読に戻す — 開くと既読になるので、後で読み直す印として戻せる。 */}
        {onMarkUnread && folder !== "sent" && email?.read && (
          <IconBtn
            icon={Mail}
            title={t("reader.markUnread")}
            onClick={onMarkUnread}
          />
        )}
        {/* このメールからルールを作成（差出人ドメインを初期条件に）。 */}
        {onCreateRule && email && (
          <IconBtn
            icon={ListFilter}
            title={t("reader.createRule")}
            onClick={onCreateRule}
          />
        )}
        {folder !== "trashed" ? (
          <IconBtn
            icon={Trash2}
            title={t("action.trash")}
            onClick={onTrash}
            tone="danger"
          />
        ) : (
          <IconBtn
            icon={RotateCcw}
            title={t("reader.restore")}
            onClick={onRestore}
          />
        )}
        {onReportSpam &&
          folder !== "trashed" &&
          folder !== "junk" &&
          folder !== "sent" && (
            <IconBtn
              icon={ShieldAlert}
              title={t("reader.reportSpam")}
              onClick={onReportSpam}
              tone="danger"
            />
          )}
        {/* 重要度をこのツールバーからも設定（学習シグナル）。現在値を色で表示。 */}
        {folder !== "sent" && (
          <ImportanceMenu
            current={email.importance}
            onPick={onImportanceFeedback}
          />
        )}

        <Divider />

        {/* ② 表示 */}
        {outlineAllowed && (
          <IconBtn
            icon={List}
            title={t("reader.outline.toggle")}
            onClick={toggleTree}
            active={showTree}
          />
        )}
        <IconBtn
          icon={copied ? Check : Copy}
          title={copied ? t("reader.copied") : t("reader.copy")}
          onClick={copyBody}
          tone={copied ? "ok" : undefined}
        />
        <div className="ml-0.5 flex items-center gap-0.5 rounded-lg border border-border px-1 py-0.5">
          <button
            onClick={zoomOut}
            disabled={zoom <= 0.8}
            title={t("reader.zoomOut")}
            className="grid size-6 place-items-center rounded text-fg-muted hover:bg-surface-2 hover:text-fg disabled:opacity-40"
          >
            <ZoomOut className="size-3.5" />
          </button>
          <button
            onClick={() => setZoom(1)}
            title={t("reader.zoomReset")}
            className="min-w-[2.5rem] rounded px-1 text-center text-[11px] tabular-nums text-fg-muted hover:bg-surface-2 hover:text-fg"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            onClick={zoomIn}
            disabled={zoom >= 2.5}
            title={t("reader.zoomIn")}
            className="grid size-6 place-items-center rounded text-fg-muted hover:bg-surface-2 hover:text-fg disabled:opacity-40"
          >
            <ZoomIn className="size-3.5" />
          </button>
        </div>
        <IconBtn
          icon={fullscreen ? Minimize2 : Maximize2}
          title={
            fullscreen ? t("reader.fullscreen.off") : t("reader.fullscreen.on")
          }
          onClick={() => setFullscreen((v) => !v)}
          active={fullscreen}
        />

        {/* ✨AI: 読む時のAIの入口（要約・質問・翻訳）。返信とは別。 */}
        <button
          onClick={() => setAiOpen((v) => !v)}
          aria-pressed={aiOpen}
          title={t("reader.ai.toggle")}
          className={cn(
            "ml-1 flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors",
            aiOpen
              ? "border-accent bg-accent text-white"
              : "border-accent/40 bg-accent-soft text-accent hover:opacity-90",
          )}
        >
          <Sparkles className="size-3.5" />
          {t("reader.ai.label")}
        </button>

        {/* ③ 返信（主役） */}
        <div className="ml-auto flex items-center gap-1.5">
          <ReplyButton onReply={replyAndExitFullscreen} />
          <AiReplyButton onReply={replyAndExitFullscreen} />
        </div>
      </div>

      {/* この会話に保存済みの下書き → ワンクリックで続きを書く（Gmail的）。 */}
      {draft && onResumeDraft && (
        <button
          onClick={() => onResumeDraft(draft)}
          title={t("draft.resume")}
          className="flex w-full items-center gap-2 border-b border-amber-300/40 bg-amber-50/60 px-5 py-2 text-left text-xs text-amber-800 transition-colors hover:bg-amber-100/70 dark:bg-amber-400/10 dark:text-amber-300 dark:hover:bg-amber-400/20"
        >
          <PenLine className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">
            {t("draft.inThread")}
            {draft.subject ? `：${draft.subject}` : ""}
          </span>
          <span className="shrink-0 font-medium underline underline-offset-2">
            {t("draft.resume")}
          </span>
        </button>
      )}

      {/* 危険メール警告（フィッシング/スパム）— リンクや認証情報の入力を促す詐欺への
          注意喚起。重要度とは別軸で、開いた瞬間に最上部で警告する。 */}
      {email.threat && (
        <div className="flex flex-wrap items-start gap-2 border-b border-high/40 bg-high-soft px-5 py-2.5 text-xs text-high">
          <ShieldAlert className="mt-0.5 size-4 shrink-0" />
          <p className="min-w-0 flex-1 leading-relaxed">
            <span className="font-semibold">
              {email.threat === "phishing"
                ? t("threat.phishing.title")
                : t("threat.spam.title")}
            </span>
            {email.threat === "phishing" && <> {t("threat.phishing.body")}</>}
          </p>
          {/* 誤検知/確定の振り分け: 問題無し(安全学習) / スパムに分類(報告＋迷惑メール)。 */}
          <span className="flex shrink-0 items-center gap-1.5">
            {onMarkSafe && (
              <button
                onClick={onMarkSafe}
                className="rounded-md border border-high/40 bg-surface px-2 py-1 font-medium text-fg-muted transition-colors hover:border-emerald-500 hover:text-emerald-600"
              >
                {t("threat.markSafe")}
              </button>
            )}
            {onReportSpam &&
              folder !== "trashed" &&
              folder !== "junk" &&
              folder !== "sent" && (
                <button
                  onClick={onReportSpam}
                  className="rounded-md border border-high/50 bg-surface px-2 py-1 font-medium text-high transition-colors hover:bg-high hover:text-white"
                >
                  {t("threat.reportSpam")}
                </button>
              )}
          </span>
        </div>
      )}

      {/* OpenProject 紐付け: このメールから起票した WP の“今の状態”を表示（双方向の
          読み戻し）。クリックで WP を別タブで開く（外部URLなので _blank 可）。
          本文＋AIパネルの flex 行の上に、全幅の帯として置く。 */}
      {openProjectLink && (
        <a
          href={openProjectLink.url}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-2 border-b border-border bg-surface px-5 py-2 text-xs text-fg-muted transition-colors hover:bg-surface-2"
          title={openProjectLink.subject || undefined}
        >
          <FolderKanban className="size-4 shrink-0 text-accent" />
          <span className="shrink-0 font-medium text-fg">
            OpenProject #{openProjectLink.id}
          </span>
          {openProjectLink.status && (
            <span className="shrink-0 rounded-full border border-border px-2 py-0.5">
              {openProjectLink.status}
            </span>
          )}
          {openProjectLink.dueDate && (
            <span className="shrink-0">
              {t("op.linked.due")} {openProjectLink.dueDate}
            </span>
          )}
          {openProjectLink.subject && (
            <span className="min-w-0 flex-1 truncate text-fg-subtle">
              {openProjectLink.subject}
            </span>
          )}
        </a>
      )}

      {/* 本文（左・スクロール）＋ 読むAIパネル（右・全高の列）。以前は本文スクロール内の
          小箱（狭いと本文の上に回り、スクロールで消える＝見づらい）だったのを、安定した
          全高の右カラムにして常時見えるようにした。本文側は min-w-0 で、左の
          ThreadOutlineRail と並んでも幅が潰れないようにする。 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
      <div ref={scrollerRef} className="min-w-0 flex-1 overflow-y-auto px-6 pb-7">
        {/* Top spacing on the inner row (not the scroller) so the thread's
            sticky カード/会話 bar pins flush to the top — a py on the scroll
            container leaves a gap above sticky top-0 that cards show through. */}
        <div className="flex gap-5 pt-7">
          {outlineAllowed && showTree && (
            <ThreadOutlineRail
              messages={thread}
              activeId={activeMsgId}
              onJump={jumpToMsg}
            />
          )}
          <div className="min-w-0 flex-1">
            <div
              className={cn(
                "mx-auto animate-in",
                fullscreen ? "max-w-5xl" : "max-w-2xl",
              )}
            >
              <div className="flex flex-col gap-5">
                <div className="min-w-0 flex-1">
              <h2 className="text-xl font-semibold leading-snug tracking-tight">
                {email.subject}
              </h2>

              <div className="mt-4 flex items-center gap-3">
                <div
                  className="grid size-10 place-items-center rounded-full text-sm font-semibold text-white"
                  style={{ background: avatarColor(email.from.email) }}
                >
                  {initials(email.from)}
                </div>
                <div className="min-w-0">
                  <p className="flex items-center gap-1.5 text-sm font-medium text-fg">
                    <span className="truncate">{name}</span>
                    {(senderLabel === "vip" || senderLabel === "spam") && (
                      <span
                        className={cn(
                          "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold",
                          senderLabel === "vip"
                            ? "bg-amber-100 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300"
                            : "bg-high-soft text-high",
                        )}
                      >
                        {t(`contact.meta.${senderLabel}`)}
                      </span>
                    )}
                  </p>
                  <p className="truncate text-xs text-fg-subtle">
                    {email.from.email}
                  </p>
                  {email.to.length > 0 && (
                    <p
                      className="truncate text-xs text-fg-subtle"
                      title={[
                        `To: ${email.to.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(", ")}`,
                        email.cc?.length
                          ? `Cc: ${email.cc.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(", ")}`
                          : "",
                        email.bcc?.length
                          ? `Bcc: ${email.bcc.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(", ")}`
                          : "",
                      ]
                        .filter(Boolean)
                        .join("\n")}
                    >
                      宛先: {email.to.map((a) => a.name || a.email).join("、")}
                      {email.cc?.length
                        ? `（CC: ${email.cc.map((a) => a.name || a.email).join("、")}）`
                        : ""}
                      {/* BCC exists only on our own sent copies — the sending record. */}
                      {email.bcc?.length
                        ? `（BCC: ${email.bcc.map((a) => a.name || a.email).join("、")}）`
                        : ""}
                    </p>
                  )}
                  {(email.to.length > 0 || (email.cc?.length ?? 0) > 0) && (
                    <RecipientCopyMenu
                      className="mt-1"
                      people={[email.from, ...email.to, ...(email.cc ?? [])]}
                    />
                  )}
                </div>
                <span className="ml-auto text-xs text-fg-subtle">
                  {fullTime(email.date, locale)}
                  {(() => {
                    const ann = annotate(email.date, dateAnnotators, "reader");
                    return ann.length > 0 ? (
                      <span className="ml-1.5">{ann.join(" ・ ")}</span>
                    ) : null;
                  })()}
                </span>
              </div>

              {/* 付帯情報（会議・重要度・メモ）はコンパクトなチップに畳む。 */}
              <ReaderMeta
                email={email}
                classifying={classifying}
                hasNote={hasNote}
                onImportanceFeedback={onImportanceFeedback}
                onNoteSaved={onNoteSaved}
                onAddTodoDue={onAddTodoDue}
              />

              {/* 本文の「見せ方」（HTML/テキスト・翻訳）は1か所に集約。ズーム/
                  アウトラインは常時表示が要るので上部ツールバー側に残す。 */}
              <BodyViewBar
                textMode={textMode}
                onTextMode={setTextMode}
                showHtmlToggle={Boolean(
                  email.html && !(thread && thread.length > 1),
                )}
              />

              {/* Single email: attachments near the top (below the header) so they're
              always visible — critical for attachment-only mail with an empty body.
              While the live fetch is loading the metadata, show a placeholder so
              the mail never looks empty. In a thread they render inside each card. */}
              {!(thread && thread.length > 1) &&
                (email.attachments && email.attachments.length > 0 ? (
                  <AttachmentList
                    emailId={email.id}
                    attachments={email.attachments}
                    subject={email.subject}
                  />
                ) : email.hasAttachment ? (
                  // hasAttachment は一覧の bodyStructure 判定由来で、添付メタ本体は
                  // ライブ取得(get)でしか付かない。ライブ取得中は読み込み表示、確定後も
                  // 添付が無い＝取得失敗（IMAP full-source が遅い/Command failed で
                  // キャッシュ版にフォールバック）なら、無限スピナーにせず「取得失敗＋
                  // 再読み込み」を出す（押せば取り直す）。
                  loading ? (
                    <div className="mt-5 flex items-center gap-2 rounded-xl border border-border bg-surface px-3.5 py-2.5 text-xs text-fg-muted">
                      <Loader2 className="size-3.5 animate-spin" />
                      {t("reader.attachmentsLoading")}
                    </div>
                  ) : (
                    <div className="mt-5 flex items-center gap-2 rounded-xl border border-border bg-surface px-3.5 py-2.5 text-xs text-fg-muted">
                      <Paperclip className="size-3.5" />
                      <span>{t("reader.attachmentsFailed")}</span>
                      {onReloadAttachments && (
                        <button
                          onClick={onReloadAttachments}
                          className="ml-1 inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-[11px] text-fg-muted transition-colors hover:border-accent hover:text-accent"
                        >
                          <RotateCcw className="size-3" />
                          {t("reader.attachmentsRetry")}
                        </button>
                      )}
                    </div>
                  )
                ) : null)}

              {thread && thread.length > 1 ? (
                <ThreadView
                  messages={thread}
                  selectedId={email.id}
                  onOpen={onOpenMessage}
                  onReplyMessage={onReplyMessage}
                  anchorHtml={email.html}
                  anchorAttachments={email.attachments}
                  highlight={highlight}
                  expandId={expand.id}
                  expandNonce={expand.n}
                />
              ) : (
                <>
                  {email.html && !textMode ? (
                    <HtmlMailView
                      html={email.html}
                      fontScale={zoom}
                      highlight={highlight}
                    />
                  ) : (
                    <SelectableText
                      className="mt-6 whitespace-pre-wrap leading-7 text-fg/90"
                      style={{ fontSize: `${Math.round(15 * zoom)}px` }}
                    >
                      <QuotedText text={email.body} highlight={highlight} />
                    </SelectableText>
                  )}
                </>
              )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      {/* 読むAIパネル: 本文スクロールの外に出した全高の右カラム（独自スクロール）。
          狭い本文幅でも“上に回って消える”ことがなく、常に見える。 */}
      {aiOpen && (
        <aside className="flex w-[340px] max-w-[50%] shrink-0 flex-col overflow-y-auto border-l border-border bg-bg p-3">
          <ReaderAiPanel
            key={email.id}
            email={email}
            thread={thread && thread.length > 1 ? thread : undefined}
            onClose={() => setAiOpen(false)}
          />
        </aside>
      )}
      </div>
    </div>
  );
}

/**
 * Toolbar importance control: a single Flag button colored by the current
 * importance, opening a small menu (重要/通常/低). Setting importance is a
 * learning signal (same as the reason-banner chips), surfaced in the action bar
 * so it's reachable while reading. Icon-only to keep the toolbar calm.
 */
function ImportanceMenu({
  current,
  onPick,
}: {
  current?: Importance;
  onPick: (importance: Importance) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const tone =
    current === "high"
      ? "text-high"
      : current === "low"
        ? "text-fg-subtle"
        : "text-fg-muted";
  const options: { value: Importance; label: string }[] = [
    { value: "high", label: t("importance.high") },
    { value: "normal", label: t("importance.normal") },
    { value: "low", label: t("importance.low") },
  ];
  return (
    <div className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        title={t("reader.setImportance")}
        className={cn(
          "grid size-8 shrink-0 place-items-center rounded-lg transition-colors hover:bg-surface-2",
          open ? "bg-surface-2 text-fg" : tone,
        )}
      >
        <Flag className={cn("size-4", current === "high" && "fill-high/20")} />
      </button>
      {open && (
        <>
          <button
            aria-hidden
            onClick={() => setOpen(false)}
            className="fixed inset-0 z-40 cursor-default"
          />
          <div className="absolute left-0 top-9 z-50 flex min-w-28 flex-col overflow-hidden rounded-lg border border-border bg-surface py-1 shadow-[var(--shadow)]">
            <span className="px-2.5 py-1 text-[10px] font-medium text-fg-subtle">
              {t("reader.learn")}
            </span>
            {options.map((o) => (
              <button
                key={o.value}
                onClick={() => {
                  onPick(o.value);
                  setOpen(false);
                }}
                className={cn(
                  "flex items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-surface-2",
                  current === o.value
                    ? "font-semibold text-fg"
                    : "text-fg-muted",
                )}
              >
                <Flag
                  className={cn(
                    "size-3.5",
                    o.value === "high"
                      ? "text-high"
                      : o.value === "low"
                        ? "text-fg-subtle"
                        : "text-fg-muted",
                  )}
                />
                {o.label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/**
 * TODO コントロール。既定（主クリック）は会話（スレッド）単位。スレッドがある
 * メールでは右のキャレットから「この1通だけ」を選べる。会話が進めばTODOは最新に
 * 追従し、一覧も会話ごとに1行にまとまる（重複しない）。スレッドの無いメールでは
 * キャレットを出さず、主クリックがそのまま1通TODOになる。
 */
function TodoControl({
  isTodo,
  isThreadTodo,
  isMessageTodo,
  onToggleThread,
  onToggleMessage,
}: {
  isTodo: boolean;
  isThreadTodo: boolean;
  isMessageTodo: boolean;
  onToggleThread: () => void;
  onToggleMessage?: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  // スレッドが無いメール: 単純トグル（＝この1通）。
  if (!onToggleMessage) {
    return (
      <IconBtn
        icon={isTodo ? SquareCheck : Square}
        title={isTodo ? t("todo.remove") : t("todo.add")}
        onClick={onToggleThread}
        active={isTodo}
      />
    );
  }

  const rowCls = (checked: boolean) =>
    cn(
      "flex items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-surface-2",
      checked ? "font-semibold text-accent" : "text-fg-muted",
    );

  return (
    <div className="relative flex items-center">
      {/* 主クリック＝会話（スレッド）単位トグル。 */}
      <IconBtn
        icon={isTodo ? SquareCheck : Square}
        title={isTodo ? t("todo.remove") : t("todo.addThread")}
        onClick={onToggleThread}
        active={isTodo}
      />
      {/* キャレット＝単位を選ぶ（会話 / この1通だけ）。 */}
      <button
        onClick={() => setOpen((v) => !v)}
        title={t("todo.chooseUnit")}
        aria-label={t("todo.chooseUnit")}
        className={cn(
          "-ml-1 grid h-8 w-4 shrink-0 place-items-center rounded-lg transition-colors hover:bg-surface-2",
          open ? "bg-surface-2 text-fg" : "text-fg-subtle",
        )}
      >
        <ChevronDown className="size-3" />
      </button>
      {open && (
        <>
          <button
            aria-hidden
            onClick={() => setOpen(false)}
            className="fixed inset-0 z-40 cursor-default"
          />
          <div className="absolute left-0 top-9 z-50 flex min-w-44 flex-col overflow-hidden rounded-lg border border-border bg-surface py-1 shadow-[var(--shadow)]">
            <span className="px-2.5 py-1 text-[10px] font-medium text-fg-subtle">
              {t("todo.unit.title")}
            </span>
            <button
              onClick={() => {
                onToggleThread();
                setOpen(false);
              }}
              className={rowCls(isThreadTodo)}
            >
              <MessagesSquare className="size-3.5 shrink-0" />
              <span className="flex-1">{t("todo.unit.thread")}</span>
              {isThreadTodo && <Check className="size-3.5 shrink-0 text-accent" />}
            </button>
            <button
              onClick={() => {
                onToggleMessage();
                setOpen(false);
              }}
              className={rowCls(isMessageTodo)}
            >
              <Mail className="size-3.5 shrink-0" />
              <span className="flex-1">{t("todo.unit.message")}</span>
              {isMessageTodo && <Check className="size-3.5 shrink-0 text-accent" />}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** Thin separator between toolbar clusters. */
function Divider() {
  return <span className="mx-1 h-5 w-px shrink-0 bg-border" />;
}

/**
 * Quiet, icon-only toolbar button (label lives in the tooltip). Uniform size
 * keeps the action bar calm; `tone` carries the few colored states.
 */
function IconBtn({
  icon: Icon,
  title,
  onClick,
  active,
  tone,
  disabled,
}: {
  icon: typeof Archive;
  title: string;
  onClick: () => void;
  active?: boolean;
  tone?: "danger" | "star" | "ok";
  disabled?: boolean;
}) {
  const hover =
    tone === "danger"
      ? "hover:bg-high-soft hover:text-high"
      : tone === "star"
        ? "hover:bg-amber-50 hover:text-amber-500 dark:hover:bg-amber-400/10"
        : "hover:bg-surface-2 hover:text-fg";
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={cn(
        "grid size-8 shrink-0 place-items-center rounded-lg transition-colors disabled:opacity-40",
        hover,
        active && tone !== "star" ? "bg-surface-2 text-fg" : "text-fg-muted",
      )}
    >
      <Icon
        className={cn(
          "size-4",
          tone === "star" && active && "fill-amber-400 text-amber-400",
          tone === "ok" && "text-emerald-600",
        )}
      />
    </button>
  );
}
