"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Sparkles,
  Send,
  Clock,
  X,
  Loader2,
  ArrowUp,
  Check,
  Wand2,
  CheckCheck,
  Save,
  Code2,
  Image as ImageIcon,
  Minimize2,
  Maximize2,
  ShieldCheck,
  Languages,
  ChevronRight,
} from "lucide-react";
import { ScheduleDialog } from "./ScheduleDialog";
import { SendConfirmDialog } from "./SendConfirmDialog";
import DOMPurify from "dompurify";
import {
  AttachmentButton,
  AttachmentChips,
  fetchAttachmentAsOutgoing,
  fileToOutgoingAttachment,
} from "./AttachmentBar";
import { ATTACHMENT_TOTAL_CAP, totalAttachmentBytes } from "@/lib/attachments";
import { reportNet } from "@/lib/net-health";
import { plainTextToHtml, wrapHtmlBody, quoteBlock, extractInlineImages } from "@/lib/html-mail";
import { formatBytes } from "./StorageMeter";
import { useI18n } from "@/lib/i18n";
import type { OutgoingAttachment } from "@/lib/types";
import { buildSegments, pendingCount } from "@/lib/diff";
import { DraftEditor, type DraftEditorHandle } from "./tiptap/DraftEditor";
import { RichEditor, type RichEditorHandle } from "./tiptap/RichEditor";
import { createImeEnterGuard, type ImeEnterGuard } from "./tiptap/imeEnter";
import { RecipientFields, type RecipientValues } from "./RecipientFields";
import { ComposerChat } from "./ComposerChat";
import {
  composeTitle,
  formatAddressList,
  looksLikeAddressList,
  parseAddressList,
  separateQuote,
  type ComposeInit,
} from "./compose";
import type { AccountInfo } from "@/lib/email/accounts";

// 表示＝AIへ送る命令を兼ねる。ロケール別に t() で解決した文字列をそのまま指示に使う
// （AIは各言語の指示を解釈する）。
const QUICK_PROMPT_KEYS = [
  "composer.preset.polite",
  "composer.preset.shorter",
  "composer.preset.casual",
  "composer.preset.english",
  "composer.preset.thanks",
] as const;

// AIアシスタントの指示入力での送信キー設定（端末に保存）。
// true: Enter=送信 / Shift+Enter=改行。 false(既定): Enter=改行 / Shift+Enter=送信。
const ENTER_SEND_KEY = "asanagi:ai-enter-send";
function loadEnterSend(): boolean {
  if (typeof window === "undefined") return false;
  return localStorage.getItem(ENTER_SEND_KEY) === "1";
}

/**
 * fetch with a hard timeout. Sending must never hang the UI forever: the desktop
 * build runs the API as a local standalone server where the route's `maxDuration`
 * does NOT apply, so a non-responding request would otherwise leave the spinner
 * turning with no error. Bounding it makes failure surface as the existing
 * 「未送信へ退避＋赤バナー」path instead. SEND_TIMEOUT_MS is set well ABOVE the
 * server-side SMTP/IMAP limits (~80s worst case) so a genuinely slow-but-OK send
 * is never aborted — aborting one that actually went out would risk a double send.
 */
const SEND_TIMEOUT_MS = 120_000;
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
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

// 初回下書きの「最初のトークンが来るまで」の上限。オンプレ/ローカルAIが接続不可・
// 無応答のとき、スピナーが永久に回る（サーバのルートが返らない）のを防ぐ安全網。
// 接続済みで遅いだけなら逐次が始まった時点で解除する＝生成は途中で打ち切らない。
const AI_DRAFT_TTFT_TIMEOUT_MS = 45_000;
// 逐次開始後、無進捗がこの時間続いたらストールとみなして打ち切る。オンプレ弱モデルは
// 「最初の1行は返すが途中で止まる」ことが散発し、以前は初回トークンで安全網タイマを
// 解除していたため、以後はスピナーが永久に回っていた（ユーザー報告「一生終わらない」）。
// トークンが届くたびにリセットするので、進んでいる限り打ち切らない＝遅いだけの生成は生かす。
const AI_DRAFT_IDLE_TIMEOUT_MS = 30_000;

// 作成中の下書きを自動バックアップする間隔（最後の編集からこの秒数アイドルで保存）。
// PCのフリーズ/クラッシュで書きかけを失わないための安全網。同じ draft id を使い回して
// 上書き更新するだけなので、保存のたびにファイルが増える（＝容量を圧迫する）ことはない。
const AUTOSAVE_MS = 2_500;

interface HistoryItem {
  id: string;
  instruction: string;
  scope: "selection" | "whole";
  count: number;
}

export function ReplyComposer({
  init,
  accounts,
  aiConfigured,
  onSent,
  onClose,
  onNeedsReauth,
  onSavedDraft,
  onRetainedFailed,
  minimized,
  onMinimize,
  onRestore,
}: {
  /** Prepared initial state (kind/mode/recipients/subject/body) — compose.ts. */
  init: ComposeInit;
  /** Configured accounts — for the 送信元 display and (multi-account) picker. */
  accounts: AccountInfo[];
  aiConfigured: boolean;
  onSent: (kind: "sent" | "scheduled") => void;
  onClose: () => void;
  /** Auth expired mid-send → open 接続設定 so the user can re-auth. */
  onNeedsReauth: () => void;
  /** Draft saved locally → parent closes the composer and refreshes the count. */
  onSavedDraft: () => void;
  /**
   * A send/schedule attempt FAILED and the message was auto-retained as a
   * 未送信 draft. Parent refreshes the sidebar alert — WITHOUT closing the
   * composer, so the user can read the error and retry immediately.
   */
  onRetainedFailed?: () => void;
  /** Minimized to a bottom-right dock (kept mounted so the draft is preserved). */
  minimized?: boolean;
  onMinimize?: () => void;
  onRestore?: () => void;
}) {
  const { t } = useI18n();
  // Which account to send from. Defaults to the conversation's account (reply)
  // or the active account (new mail); user can switch when 2+ are configured.
  const [account, setAccount] = useState<string | undefined>(
    init.account ?? accounts[0]?.key,
  );
  // Switching account on a reply means it can't join the original Gmail/IMAP
  // thread (threadId is account-specific) — it goes out as a fresh message.
  const accountChanged = Boolean(init.threadId) && account !== init.account;
  const fromAccount = accounts.find((a) => a.key === account);
  const [subject, setSubject] = useState(init.subject);
  const [recipients, setRecipients] = useState<RecipientValues>({
    to: formatAddressList(init.to),
    cc: formatAddressList(init.cc),
    bcc: formatAddressList(init.bcc ?? []),
  });
  const [initialDraft, setInitialDraft] = useState<string | null>(null);
  const [body, setBody] = useState("");
  const [pending, setPending] = useState(0);
  const [generating, setGenerating] = useState(init.mode === "ai");
  // 下書きが逐次到着し始めたら true。全面オーバーレイを外してエディタに流れる
  // 本文を見せる（＝逐語の意味）。生成完了まで送信はロックしたまま。
  const [streamingDraft, setStreamingDraft] = useState(false);
  // AI初回下書きが接続不可・無応答・エラーで作れなかった（引用付きの手書き用
  // テンプレにフォールバック済み）。接続復帰後に「AIで再生成」を出す目印。
  const [aiFailed, setAiFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  // Persistent send error (draft is kept) — clearer than a transient alert
  // for the「送ったつもりが送れてない」problem.
  const [sendError, setSendError] = useState<string | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  // 自動バックアップ: 直近に自動保存した時刻（UIの小さな「自動保存」表示用）。
  const [autosavedAt, setAutosavedAt] = useState<number | null>(null);
  const autosaveBusyRef = useRef(false);
  // この控えを autosave が「新規作成」したか。破棄時に消すのはこの場合だけ
  // （既存の下書きを開いた場合や送信失敗の退避控えは破棄で消さない）。
  const autosaveOwnedRef = useRef(false);
  // 新規メールの「要件→AIで下書き」MVP。要件メモの入力と、パネルを閉じて手書きに
  // 切り替えたかのフラグ。生成すると本文が流れ込み、件名もAIが作る（返信と違い Re: 無し）。
  const [briefInput, setBriefInput] = useState("");
  const [briefDismissed, setBriefDismissed] = useState(false);
  const [showSchedule, setShowSchedule] = useState(false);
  const [confirm, setConfirm] = useState<{
    from: string;
    to: string;
    cc?: string;
    bcc?: string;
    subject: string;
    attachmentCount: number;
    warnings: string[];
  } | null>(null);
  const [subjectBusy, setSubjectBusy] = useState(false);
  const [input, setInput] = useState("");
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [selectionText, setSelectionText] = useState("");
  // AIレール: 添削（本文を書き換える）/ 相談（本文は触らずマルチターンで相談）。
  const [railMode, setRailMode] = useState<"edit" | "chat">("edit");
  const [attachments, setAttachments] = useState<OutgoingAttachment[]>(init.attachments ?? []);
  // True while a forward is pulling the original's attachment bytes.
  const [attaching, setAttaching] = useState(false);
  const [dragging, setDragging] = useState(false);
  // HTML送信: default on when replying to an HTML mail or reopening an HTML draft.
  const [htmlSend, setHtmlSend] = useState<boolean>(
    init.htmlSend ?? Boolean(init.source?.html),
  );
  // リッチ編集モード: rich HTML editor with inline images (opt-in). 添削 stays in
  // the plain editor; rich mode implies HTML send.
  const [richMode, setRichMode] = useState(false);
  const [richText, setRichText] = useState("");
  const [richSeed, setRichSeed] = useState<string | null>(null);
  // AI whole-message proposal for rich mode (preview → apply, no inline diff).
  const [richProposal, setRichProposal] = useState<string | null>(null);
  const richEditorRef = useRef<RichEditorHandle>(null);
  const editorRef = useRef<DraftEditorHandle>(null);

  // 相談（ComposerChat）に渡す文脈: この会話（履歴＋元メール、id で重複排除）。
  // new/forward では空のこともある（本文外の相談だけでも成立する）。
  const chatContext = useMemo(() => {
    const seen = new Set<string>();
    const out = [];
    for (const e of [...(init.history ?? []), ...(init.source ? [init.source] : [])]) {
      if (!e || (e.id && seen.has(e.id))) continue;
      if (e.id) seen.add(e.id);
      out.push(e);
    }
    return out;
  }, [init.history, init.source]);
  // リッチモードで read-only 引用を本文へ再付与する HTML を組み立てる
  // （エディタのシード／添削提案の適用で共用）。
  const buildQuoteHtml = () =>
    quoteText
      ? `<br>${
          init.source?.html
            ? quoteBlock(DOMPurify.sanitize(init.source.html))
            : quoteBlock(plainTextToHtml(quoteText))
        }`
      : "";
  // 相談・添削・レビュー・翻訳が参照する「自分の本文(head)」。プレーンは引用が
  // エディタ外なので editor のテキスト＝head。リッチはエディタに引用も載って
  // いるので separateQuote で引用を落とす。これで引用が AI に一切渡らない
  // （＝「添削は自分の書いた文章だけ」。リッチで引用まで直そうとして遅くなる
  // 事故の解消。プレーン側は従来どおり）。
  const getDraftText = () => {
    if (richMode) {
      const text = richEditorRef.current?.getText() ?? richText;
      return separateQuote(text, quoteText || undefined).head;
    }
    return editorRef.current?.getText() ?? body;
  };
  // AI指示入力の Enter 判定: IME 変換確定の Enter で送信しない（WKWebView は
  // isComposing=false で確定Enterが届くため自前追跡＋keyCode229も見る。imeEnter）。
  const instrImeRef = useRef<ImeEnterGuard | null>(null);
  if (instrImeRef.current === null) instrImeRef.current = createImeEnterGuard();
  const instrIme = instrImeRef.current;
  // In-flight AI request — 中止 button aborts it (initial draft / suggest).
  const abortRef = useRef<AbortController | null>(null);
  // Guards async state updates (initial-draft generation & regenerate) against a
  // composer that unmounted mid-flight. Mirrors the old per-effect `active` flag,
  // but shared so a button-triggered regenerate uses the same guard.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // Tracks the draft id this composer owns (from reopening a saved draft, or
  // assigned when we auto-retain after a send failure). Reused so a failed
  // retry updates the SAME 未送信 draft instead of piling up duplicates.
  const retainedIdRef = useRef<string | undefined>(init.draftId);
  // AIが出した下書きの自筆部分（引用なし）。送信成功時に、ユーザーが実際に
  // 送った自筆 head と対にして教師データ(.data)へ記録する（返信文体の差分学習）。
  const aiBaselineRef = useRef<string | null>(null);
  // 指示入力の送信キー（Enter送信 ⇄ Shift+Enter送信）。端末に保存。
  const [enterToSend, setEnterToSend] = useState(loadEnterSend);
  const toggleEnterSend = () =>
    setEnterToSend((v) => {
      const next = !v;
      try {
        localStorage.setItem(ENTER_SEND_KEY, next ? "1" : "0");
      } catch {
        /* private mode — preference just won't stick */
      }
      return next;
    });

  const reviewing = pending > 0;

  // 失礼チェック（レビュー型添削）: 書き換えず、問題箇所＋修正の意図をコメントで返す。
  const [polite, setPolite] = useState<{
    loading: boolean;
    ok?: boolean;
    overall?: string;
    issues?: { quote: string; comment: string }[];
    error?: string;
  } | null>(null);
  async function runReview() {
    const current = getDraftText(); // 引用を除いた自分の本文だけをレビュー
    if (!current.trim()) {
      setNote(t("composer.toast.noBody"));
      return;
    }
    setPolite({ loading: true });
    try {
      const res = await fetch("/api/ai/review", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ draft: current, email: init.source, subject }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? t("composer.toast.suggestFailed"));
      setPolite({
        loading: false,
        ok: data.ok,
        overall: data.overall,
        issues: data.issues ?? [],
      });
    } catch (e) {
      setPolite({
        loading: false,
        error: e instanceof Error ? e.message : t("composer.toast.suggestFailed"),
      });
    }
  }

  // 下書きを翻訳して確認（書き換えない・既定は英訳）。海外の相手に出す前の
  // チェック用。translate は逐語ストリーム＋内部で構造化PIIをマスクするので
  // 本文がそのまま外部AIに渡らない（local-first）。引用部は除いて新規本文だけ訳す。
  const [trCheck, setTrCheck] = useState<{
    loading: boolean;
    text: string;
    error?: string;
  } | null>(null);
  const translateCheck = async () => {
    const current = getDraftText(); // 引用を除いた新規本文だけを訳す
    if (!current.trim()) {
      setNote(t("composer.toast.noBody"));
      return;
    }
    if (trCheck?.loading) return;
    setTrCheck({ loading: true, text: "" });
    try {
      const res = await fetch("/api/ai/translate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: current, target: "en", part: "main" }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error ?? t("composer.toast.suggestFailed"));
      }
      // text/plain の逐語ストリームを読み、届いた端からプレビューに反映。
      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      let acc = "";
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          acc += decoder.decode(value, { stream: true });
          setTrCheck({ loading: true, text: acc });
        }
        acc += decoder.decode();
      }
      setTrCheck({ loading: false, text: acc });
    } catch (e) {
      setTrCheck({
        loading: false,
        text: "",
        error: e instanceof Error ? e.message : t("composer.toast.suggestFailed"),
      });
    }
  };

  const cancelAi = () => abortRef.current?.abort();

  // Initial draft. Plain modes start from the prepared body; "ai" asks the
  // model to draft a reply — or, for forwards, a short forwarding note that
  // goes above the quoted original (subject stays "Fwd:").
  // Replies keep the quoted original below the new text (メールの礼儀:
  // top-posting with the ">" quote preserved for the recipient's context).
  // 引用（元メッセージ）はエディタの外に read-only で置く。巨大スレッドを編集領域に
  // 入れると、tiptap の単一段落（SingleDocument）が巨大化し、WKWebView が打鍵ごとに
  // その段落全体を再レイアウトして入力がもたつく。fresh reply は init.quote、再開した
  // 下書き（kind:"new"・フル本文で引用情報なし）は構造検出で head/引用を分離する。
  // forward は従来どおり（引用＝転送元はエディタ内のまま）。
  const { head: initialHead, quote: quoteText } = useMemo(() => {
    if (init.kind === "forward") return { head: init.body, quote: "" };
    if (init.quote) return { head: init.body, quote: init.quote };
    return separateQuote(init.body);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- init はコンポーザ生存中は不変
  }, []);
  // 引用プレビュー（read-only）の開閉。既定は畳む（返信文に集中）。
  const [showQuote, setShowQuote] = useState(false);
  // 送信/保存時にだけ引用を本文へ再結合する（編集中は head だけを扱う）。
  const withQuote = (text: string) =>
    quoteText ? `${text.replace(/\s+$/, "")}\n\n${quoteText}` : text;

  // 引用の折りたたみ表示用。畳んでいると本文が途中で「切れた/消えた」ように見え不安
  // （B4）。行数と先頭1行（ゴースト）を出し、「欠落ではなく畳んでいる・送信時に付く」
  // と一目で分かるようにする。引用記号(>)は行頭だけ剥がす。
  const quoteLineCount = quoteText ? quoteText.split(/\r?\n/).length : 0;
  const quoteGhost = quoteText
    ? (quoteText.split(/\r?\n/).find((l) => l.replace(/^>+\s*/, "").trim()) ?? "")
        .replace(/^>+\s*/, "")
        .trim()
        .slice(0, 80)
    : "";

  // AI初回下書きの生成（初回マウント時と「AIで再生成」ボタンで共用）。接続不可・
  // 無応答でスピナーが永久に回らないよう、最初のトークンが来るまでに安全網タイマを
  // 置く。失敗時は必ず引用付きの手書きテンプレにフォールバックし、aiFailed を立てる。
  const runAiDraft = async (ctrl: AbortController) => {
    const source = init.source;
    if (!source) return;
    const isForward = init.kind === "forward";
    if (mountedRef.current) {
      setGenerating(true);
      setStreamingDraft(false);
      setAiFailed(false);
      setNote(null);
    }
    let got = false; // 使えるスナップショットを1つでも受け取ったか
    let timedOut = false;
    // 無進捗タイマ。最初のトークンまでは TTFT（接続不可/無応答の検知）、逐次が始まれば
    // IDLE（途中ストールの検知）に切り替える。トークンが届くたびに armIdle で張り直す
    // ので、進んでいる限り打ち切らない（遅いだけの生成は生かす）。止まった生成だけ
    // 打ち切り、スピナーの永久回転を防ぐ。
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const armIdle = (ms: number) => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, ms);
    };
    armIdle(AI_DRAFT_TTFT_TIMEOUT_MS);
    try {
      const res = await fetch("/api/ai/reply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ctrl.signal,
        body: JSON.stringify({
          email: source,
          account,
          // Conversation so far (oldest first) — drafting context.
          history: init.history,
          guidance: isForward ? t("composer.ai.forwardIntro") : undefined,
        }),
      });
      if (!res.ok) {
        // 生成前エラー（設定不備等）はJSONで返る。定型文にフォールバック。
        const data = await res.json().catch(() => ({}));
        if (!mountedRef.current) return;
        setInitialDraft(initialHead);
        if (data.error) {
          setNote(t("composer.toast.genFailed"));
          setAiFailed(true);
        }
        return;
      }
      // NDJSON（1行＝下書きスナップショット）を逐次読みし、届いた端から
      // エディタへ流し込む（生成中はエディタはオーバーレイでロック）。
      const applySnap = (o: { subject?: string; body?: string }) => {
        if (isForward) {
          // Keep the Fwd: subject; the AI note sits above the quote block.
          setInitialDraft(`${(o.body ?? "").trim()}\n${init.body}`);
        } else {
          // 件名は用意済みの「Re: 元件名」を保持する。AIに件名を作り直させると
          // スレッドの件名が勝手に変わって困る（ユーザー報告）。件名を変えたい
          // ときは件名欄の ✨ ボタン（generateSubject）で任意に生成できる。
          // 末尾の空行は落とす（モデルが本文末に余分な改行を付けると、エディタの
          // 署名の下に大きな空白が残る＝ユーザー報告「下に空白がめちゃめちゃある」）。
          setInitialDraft((o.body ?? "").replace(/\s+$/, ""));
        }
      };
      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let failed = false;
      let completed = false; // done:true を受け取った＝生成完了
      const handleLine = (line: string) => {
        const s = line.trim();
        if (!s) return;
        let o: {
          subject?: string;
          body?: string;
          done?: boolean;
          ai?: boolean;
          error?: string;
        };
        try {
          o = JSON.parse(s);
        } catch {
          return; // 不完全行は無視（通常は buf 側に残る）
        }
        if (o.error) {
          failed = true;
          return;
        }
        if (!got) {
          setStreamingDraft(true); // 初回トークン到着＝接続OK。エディタを表に出す
        }
        got = true;
        armIdle(AI_DRAFT_IDLE_TIMEOUT_MS); // 進捗あり＝ストール検知タイマを張り直す
        applySnap(o);
        if (o.done) {
          // 完了シグナル。これ以上の進捗は無いので無進捗タイマを止め、ストリームの
          // クローズを待たずに読み取りを終える（サーバが usage 集計等で close を
          // 遅らせても「本文完成なのにスピナーが回り続ける」のを防ぐ）。
          completed = true;
          if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = null;
          }
        }
        // AIの本文（引用前）を控え、送信時に実送信との差分を学習する。
        if (o.done && o.ai && !isForward && o.body) aiBaselineRef.current = o.body;
      };
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!mountedRef.current) return;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop() ?? ""; // 末尾の未完行は次回へ
          for (const ln of lines) handleLine(ln);
          if (completed) break; // done 到着＝クローズ待ちせず即終了
        }
        if (!completed && buf) handleLine(buf); // 最終行（close 前に done 未達のとき）
      }
      if (!mountedRef.current) return;
      if (!got) {
        // 1行も受け取れなかった＝引用付きの定型文を用意して手書きできるようにする。
        setInitialDraft(initialHead);
      }
      if (failed) {
        // 途中まで受け取れていてもエラー行で終わった場合は再生成導線を出す。受け取り
        // 済みの本文はそのまま残す（中止と同じく「その時点で保持」）。
        setNote(t("composer.toast.genFailed"));
        setAiFailed(true);
      }
    } catch (e) {
      if (!mountedRef.current) return;
      // 受け取った本文があるなら「その時点で保持」（中止＝全リセットをやめる）。1行も
      // 来ていなければ引用付きの定型文に戻して手書きできるようにする。
      if (!got) setInitialDraft(initialHead);
      if ((e as Error).name === "AbortError") {
        if (timedOut) {
          // 途中ストール or 接続不可・無応答でタイムアウト＝「つなぎ直して再生成」導線。
          setNote(t("composer.toast.genTimeout"));
          setAiFailed(true);
        } else {
          // ユーザーが「中止」。受け取り済みの本文はそのまま残し、気が変わって接続し
          // 直したときのために「AIで再生成」導線も残す。
          setNote(t("composer.toast.genCancelled"));
          setAiFailed(true);
        }
      } else {
        setNote(t("composer.toast.genFailed"));
        setAiFailed(true);
      }
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (mountedRef.current) {
        setGenerating(false);
        setStreamingDraft(false);
      }
    }
  };

  useEffect(() => {
    if (init.mode === "plain" || !init.source) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot init, no fetch
      setInitialDraft(initialHead);
      setGenerating(false);
      return;
    }
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    void runAiDraft(ctrl);
    return () => {
      ctrl.abort(); // leaving the composer cancels the request too
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // AIで再生成（タイムアウト/失敗後、接続を直してからもう一度）。手書き中の本文を
  // 上書きするため、失敗フォールバック直後の導線としてのみ出す（aiFailed）。
  const regenerateAi = () => {
    if (generating || !init.source) return;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    void runAiDraft(ctrl);
  };

  /**
   * 新規メール: 要件メモ（briefInput）から件名＋本文をAIで生成して本文へ流し込む。
   * 返信の runAiDraft と同じ逐次（NDJSON）＋TTFTタイムアウト方針。新規なので件名も採用。
   * 失敗/タイムアウトしても本文は空のままなので、生成パネルが再表示されて再試行できる。
   */
  async function composeFromBrief() {
    const brief = briefInput.trim();
    if (!brief || generating) return;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setGenerating(true);
    setStreamingDraft(false);
    setAiFailed(false);
    setNote(null);
    let got = false;
    let timedOut = false;
    // runAiDraft と同じ無進捗タイマ（TTFT→IDLE）。途中ストールで永久スピナーにしない。
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const armIdle = (ms: number) => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, ms);
    };
    armIdle(AI_DRAFT_TTFT_TIMEOUT_MS);
    try {
      const res = await fetch("/api/ai/compose", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ctrl.signal,
        body: JSON.stringify({
          brief,
          account,
          toNames: parseAddressList(recipients.to)
            .map((a) => a.name)
            .filter((n): n is string => !!n),
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (mountedRef.current && data.error) {
          setNote(t("composer.toast.genFailed"));
          setAiFailed(true);
        }
        return;
      }
      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let failed = false;
      let completed = false; // done:true を受け取った＝生成完了
      const handleLine = (line: string) => {
        const s = line.trim();
        if (!s) return;
        let o: { subject?: string; body?: string; done?: boolean; ai?: boolean; error?: string };
        try {
          o = JSON.parse(s);
        } catch {
          return;
        }
        if (o.error) {
          failed = true;
          return;
        }
        if (!got) {
          setStreamingDraft(true); // 初回トークン到着＝接続OK
        }
        got = true;
        armIdle(AI_DRAFT_IDLE_TIMEOUT_MS); // 進捗あり＝ストール検知タイマを張り直す
        if (o.subject) setSubject(o.subject); // 新規は件名も採用（Re: 無し）
        setInitialDraft(o.body ?? "");
        if (o.done) {
          // 完了シグナル。クローズ待ちせず即終了（runAiDraft と同じ・永久スピナー対策）。
          completed = true;
          if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = null;
          }
        }
      };
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!mountedRef.current) return;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          for (const ln of lines) handleLine(ln);
          if (completed) break; // done 到着＝クローズ待ちせず即終了
        }
        if (!completed && buf) handleLine(buf);
      }
      if (mountedRef.current && (failed || !got)) {
        setNote(t("composer.toast.genFailed"));
        setAiFailed(true);
      }
    } catch (e) {
      if (mountedRef.current) {
        if ((e as Error).name === "AbortError" && timedOut) setNote(t("composer.toast.genTimeout"));
        else if ((e as Error).name !== "AbortError") setNote(t("composer.toast.genFailed"));
      }
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (mountedRef.current) {
        setGenerating(false);
        setStreamingDraft(false);
      }
    }
  }

  // Forwarding carries the original's attachments. The quote block only
  // reproduces text, so without this the attachments silently vanish on a
  // forward. Fetch each one's bytes on demand and add them (respecting the
  // shared size cap). Reopened drafts already carry their attachments
  // (init.attachments), so this only runs for a fresh forward.
  useEffect(() => {
    const source = init.source;
    const atts = source?.attachments;
    if (
      init.kind !== "forward" ||
      !source ||
      !atts?.length ||
      (init.attachments?.length ?? 0) > 0
    )
      return;
    let active = true;
    const ctrl = new AbortController();
    (async () => {
      setAttaching(true);
      try {
        const fetched: OutgoingAttachment[] = [];
        for (const a of atts) {
          try {
            fetched.push(await fetchAttachmentAsOutgoing(source.id, a, ctrl.signal));
          } catch {
            /* one failed/aborted attachment shouldn't drop the rest */
          }
        }
        if (!active) return;
        // Keep as many as fit under the cap; warn if any were dropped (failed
        // fetch or over the limit). A fresh forward starts with no attachments.
        const kept: OutgoingAttachment[] = [];
        let dropped = atts.length - fetched.length;
        for (const f of fetched) {
          if (totalAttachmentBytes([...kept, f]) <= ATTACHMENT_TOTAL_CAP) kept.push(f);
          else dropped++;
        }
        if (kept.length) setAttachments(kept);
        if (dropped > 0) setNote(t("composer.fwdAttachSome"));
      } finally {
        if (active) setAttaching(false);
      }
    })();
    return () => {
      active = false;
      ctrl.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Rich-mode 添削: whole-message only. Sends the plain-text projection to the
   * AI and shows the revision as a proposal (preview → 適用). Applying replaces
   * the body text (formatting/images are simplified — there's no inline diff
   * for rich content).
   */
  async function runSuggestRich(instruction: string) {
    // 引用を除いた自分の本文(head)だけを添削対象にする。リッチエディタは引用も
    // 載せているので、全文を送ると引用まで直そうとして遅くなる（本件の修正）。
    const current = getDraftText();
    if (!current.trim()) {
      setNote(t("composer.toast.noBody"));
      return;
    }
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusy(true);
    setNote(null);
    setInput("");
    try {
      const res = await fetch("/api/ai/suggest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ctrl.signal,
        body: JSON.stringify({
          account,
          email: init.source,
          history: init.history,
          draft: current,
          instruction,
          subject,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? t("composer.toast.suggestFailed"));
      const revised: string = data.revised ?? current;
      if (typeof data.subject === "string" && data.subject && !subject.trim()) {
        setSubject(data.subject);
      }
      const changed = revised.trim() !== current.trim();
      setHistory((h) => [...h, { id: `t${h.length}`, instruction, scope: "whole", count: changed ? 1 : 0 }]);
      if (!changed) setNote(data.ai === false ? t("composer.toast.noKeyNoChange") : t("composer.toast.noChange"));
      else setRichProposal(revised);
    } catch (e) {
      setNote(
        (e as Error).name === "AbortError" ? t("composer.toast.suggestCancelled") : t("composer.toast.suggestFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  /**
   * Apply the rich-mode proposal: replace the user's writing (head) with the
   * revised text, then re-append the read-only quote so it isn't lost (the
   * proposal is head-only because 添削 never sees the quote).
   */
  function applyRichProposal() {
    if (richProposal == null) return;
    const hasImg = (richEditorRef.current?.getHtml() ?? "").includes("<img");
    if (hasImg && !window.confirm(t("composer.confirm.simplify"))) return;
    richEditorRef.current?.setHtml(
      wrapHtmlBody(plainTextToHtml(richProposal) + buildQuoteHtml()),
    );
    setRichText(richProposal);
    setRichProposal(null);
  }

  async function runSuggest(
    instruction: string,
    scope: "selection" | "whole",
    chat?: { role: "user" | "assistant"; content: string }[],
  ): Promise<{ changes: number; ai: boolean } | null> {
    if (!instruction.trim() || busy || reviewing) return null;
    if (richMode) {
      void runSuggestRich(instruction);
      return null;
    }
    const sel = scope === "selection" && selectionText ? selectionText : null;
    // 引用は編集領域の外（read-only）に置いたので、エディタ内容＝自分の本文(head)。
    // 以前は body=head+引用を splitQuotedDraft で毎回分割しており、そのズレで
    // 「引用部分は添削できません」の誤判定や「全体の修正が効かない」事故が出ていた。
    // 分割自体が不要になり両方解消（引用は AI に一切渡らない＝従来の意図も維持）。
    const head = editorRef.current?.getText() ?? body;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusy(true);
    setNote(null);
    setInput("");
    try {
      const res = await fetch("/api/ai/suggest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ctrl.signal,
        body: JSON.stringify({
          account,
          email: init.source, // optional context (absent for new/forward)
          history: init.history,
          draft: head,
          instruction,
          selection: sel ? { start: 0, end: 0, text: sel } : undefined,
          subject, // blank → the AI proposes one alongside the revision
          chat, // 「対話で直す」の直前までのやりとり（文脈）。添削レールからは undefined。
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? t("composer.toast.suggestFailed"));
      const revised: string = data.revised ?? head;
      // Fill the subject only if the user still hasn't typed one meanwhile.
      const proposedSubject =
        typeof data.subject === "string" && data.subject && !subject.trim()
          ? data.subject
          : null;
      if (proposedSubject) setSubject(proposedSubject);
      const segs = buildSegments(body, revised);
      const changes = pendingCount(segs);
      setHistory((h) => [...h, { id: `t${h.length}`, instruction, scope, count: changes }]);
      // The selection has now been acted on — drop its highlight and scope so the
      // next instruction defaults to whole-draft (and the selection action bar
      // hides). On the changes>0 path loadReview also clears it via setContent.
      setSelectionText("");
      editorRef.current?.clearSelection();
      if (changes === 0) {
        setNote(
          data.ai === false
            ? t("composer.toast.noKeyNoChange")
            : proposedSubject
              ? t("composer.toast.subjectSuggested")
              : t("composer.toast.noChange"),
        );
      } else {
        if (proposedSubject) setNote(t("composer.toast.subjectAlsoSuggested"));
        editorRef.current?.loadReview(segs);
      }
      return { changes, ai: data.ai !== false };
    } catch (e) {
      setNote(
        (e as Error).name === "AbortError"
          ? t("composer.toast.suggestCancelled")
          : `${t("composer.toast.suggestFailed")}${(e as Error).message && (e as Error).message !== t("composer.toast.suggestFailed") ? `: ${(e as Error).message}` : ""}`,
      );
      return null;
    } finally {
      setBusy(false);
    }
  }

  /**
   * Build the HTML alternative from the current plain body (§A: plain authoring
   * → HTML on send). New text is escaped+linkified; for replies the original's
   * real HTML is preserved in a <blockquote> (sanitized), else the plain quote
   * is escaped. Returns undefined when HTML送信 is off.
   */
  function buildHtml(headText?: string): string | undefined {
    if (!htmlSend) return undefined;
    // head（自分の本文）はエディタ ref を直読み（debounce中の body state より確実）。
    // 引用はエディタ外の read-only（quoteText）を使う。元メールの実HTMLがあれば
    // それを blockquote 化、無ければプレーン引用をエスケープして付ける。
    const head = headText ?? editorRef.current?.getText() ?? body;
    const headHtml = plainTextToHtml(head);
    let quoteHtml = "";
    if (quoteText) {
      quoteHtml = init.source?.html
        ? quoteBlock(DOMPurify.sanitize(init.source.html))
        : quoteBlock(plainTextToHtml(quoteText));
    }
    return wrapHtmlBody(quoteHtml ? `${headHtml}<br>${quoteHtml}` : headHtml);
  }

  /** Generate a subject from the current body on demand (AI, PII-masked). */
  async function generateSubject() {
    const text = getDraftText(); // 件名は自分の本文(head)から。引用は渡さない
    if (!text.trim() || subjectBusy) return;
    setSubjectBusy(true);
    setSendError(null);
    try {
      const res = await fetch("/api/ai/subject", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: text }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.subject) setSubject(data.subject);
      else setSendError(data.error ?? t("composer.toast.subjectFailed"));
    } catch {
      setSendError(t("composer.toast.subjectFailed"));
    } finally {
      setSubjectBusy(false);
    }
  }

  /** Enter/leave リッチ編集. Entering seeds the rich editor from the plain body;
   *  leaving brings the text back (inline images are dropped). */
  function toggleRichMode() {
    if (!richMode) {
      // リッチ編集に入るときは head に read-only 引用を足した HTML を種にする
      // （リッチ側は従来どおり本文＋引用を1つの編集対象として扱う）。
      setRichSeed(wrapHtmlBody(plainTextToHtml(body) + buildQuoteHtml()));
      setHtmlSend(true);
      setRichMode(true);
    } else {
      // プレーンへ戻すときは引用を再分離し、エディタには head だけを戻す
      // （引用を編集領域へ戻すと、また巨大段落になってもたつくため）。
      const text = richEditorRef.current?.getText() ?? richText;
      const { head } = separateQuote(text, quoteText || undefined);
      setBody(head);
      setInitialDraft(head);
      setRichMode(false);
    }
  }

  /** Outgoing message built from the editable recipient fields.
   *  `opts.html === false` skips the (potentially multi-second) HTML build —
   *  for replies, buildHtml() runs DOMPurify.sanitize on the original's full
   *  HTML (inline base64 images, 10MB+), which blocked the main thread for
   *  seconds on every autosave. Draft autosave discards html anyway, so it
   *  passes { html: false } to avoid paying for a value it throws away. */
  function outgoing(opts?: { html?: boolean }) {
    const includeHtml = opts?.html !== false;
    // Threading is account-specific: only carry it when sending from the
    // conversation's original account (switching account ⇒ fresh message).
    const sameAccount = account === init.account;
    const common = {
      to: parseAddressList(recipients.to),
      cc: parseAddressList(recipients.cc),
      bcc: parseAddressList(recipients.bcc),
      subject,
      inReplyTo: sameAccount ? init.inReplyTo : undefined,
      threadId: sameAccount ? init.threadId : undefined,
      account, // chosen 送信元（既定は会話の元アカウント / 新規はアクティブ）
    };
    if (richMode) {
      // Rich mode: html from the editor, inline images extracted to cid parts.
      const rawHtml = richEditorRef.current?.getHtml() ?? richSeed ?? "";
      const text = richEditorRef.current?.getText() ?? richText;
      const { html: htmlWithCids, inline } = extractInlineImages(rawHtml);
      const all = [...attachments, ...inline];
      return {
        ...common,
        body: text,
        html: wrapHtmlBody(htmlWithCids),
        attachments: all.length ? all : undefined,
      };
    }
    // head（自分の本文）は editor ref を直読み。送信/保存する本文は、編集領域の外に
    // 置いた read-only の引用(quoteText)をここで再結合して完成させる。
    const head = editorRef.current?.getText() ?? body;
    return {
      ...common,
      body: withQuote(head),
      html: includeHtml ? buildHtml(head) : undefined,
      attachments: attachments.length ? attachments : undefined,
    };
  }

  /**
   * Payload for SAVING a draft (manual or autosave). Same as outgoing() but with
   * the heavy built `html` dropped — for replies it embeds the quoted original
   * (inline base64 images included) and can reach 10MB+ per draft, bloating
   * drafts.json. The html is rebuilt from body+quote at send time; a draft only
   * needs the htmlSend flag to restore the toggle on reopen.
   */
  function outgoingForDraft() {
    // { html: false }: don't BUILD the html (plain replies sanitize the
    // original's 10MB+ HTML — seconds of main-thread block on every autosave),
    // not just discard it. Drafts restore from body+htmlSend; html is rebuilt
    // at send time. Rich mode is unaffected (its html is the editor's own
    // content and is still dropped below, as before).
    const { html: _html, ...rest } = outgoing({ html: false });
    void _html;
    return { ...rest, htmlSend };
  }

  /** Add picked/dropped files as attachments, enforcing the total size cap. */
  async function addFiles(files: FileList | File[]) {
    setSendError(null);
    try {
      const added = await Promise.all(Array.from(files).map(fileToOutgoingAttachment));
      const next = [...attachments, ...added];
      if (totalAttachmentBytes(next) > ATTACHMENT_TOTAL_CAP) {
        setSendError(
          `${t("composer.attachOverCap.pre")}${formatBytes(ATTACHMENT_TOTAL_CAP)}${t("composer.attachOverCap.post")}`,
        );
        return;
      }
      setAttachments(next);
    } catch {
      setSendError(t("composer.toast.fileReadFailed"));
    }
  }

  const removeAttachment = (i: number) =>
    setAttachments((prev) => prev.filter((_, idx) => idx !== i));

  /**
   * Remove the draft once it's been sent/scheduled (best-effort). Uses the
   * tracked id so a 未送信 draft auto-created on an earlier failed attempt is
   * cleaned up too (not just one opened from 下書き).
   */
  async function discardSavedDraft() {
    const id = retainedIdRef.current;
    if (!id) return;
    try {
      // Bounded: this runs fire-and-forget off the send critical path, so a
      // non-responding DELETE must not linger as a zombie request forever.
      await fetchWithTimeout(
        `/api/drafts/${encodeURIComponent(id)}`,
        { method: "DELETE" },
        15_000,
      );
    } catch {
      /* leftover draft is harmless; user can delete it manually */
    }
  }

  /**
   * 返信文体の教師データを1件記録（個人的無意識）: AIが出した下書き(aiBaseline)
   * と、ユーザーが実際に送った自筆部分(head)の対。差分が「このユーザーはAIの
   * どこを直すか」の学習素材になる。AI生成を使った返信のときだけ記録し、送信の
   * 成否はブロックしない（fire-and-forget）。local-first: .data 内に留まる。
   */
  function recordWritingSample() {
    const ai = aiBaselineRef.current;
    aiBaselineRef.current = null; // one-shot per compose
    if (!ai) return;
    // 教師データは自筆部分(head)のみ。リッチモードで引用を head として記録すると
    // 文体学習が汚染されるため、引用を除いて記録する。
    const finalHead = getDraftText();
    if (!finalHead.trim()) return;
    void fetch("/api/ai/writing-samples", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        account: init.account,
        subject,
        ai,
        final: finalHead,
      }),
    }).catch(() => {
      /* 学習は best-effort — 送信体験に一切影響させない */
    });
  }

  /** Save the current draft locally (.data) without sending. */
  async function saveDraft() {
    setSavingDraft(true);
    setSendError(null);
    try {
      const res = await fetch("/api/drafts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: retainedIdRef.current, ...outgoingForDraft() }),
      });
      if (!res.ok) {
        setSendError(t("composer.toast.draftSaveFailed"));
        setSavingDraft(false);
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (data?.draft?.id) retainedIdRef.current = data.draft.id;
      onSavedDraft();
    } catch {
      setSendError(t("composer.toast.draftSaveFailed"));
      setSavingDraft(false);
    }
  }

  /**
   * 作成中の下書きを静かに自動保存（デバウンスされた effect から呼ぶ）。手動保存と違い
   * スピナーもトーストも出さず、onSavedDraft（＝コンポーザを閉じる）も呼ばない。送信/生成/
   * レビュー中や、内容が空のときは保存しない。同じ draft id を使い回して1件を上書き更新。
   */
  async function autosaveNow() {
    if (autosaveBusyRef.current) return;
    if (sending || savingDraft || generating || busy || reviewing) return;
    const msg = outgoingForDraft(); // editor ref 直読みで最新の本文を保存（html は除外）
    if (!msg.body.trim() && !(msg.subject ?? "").trim() && !recipients.to.trim()) return;
    autosaveBusyRef.current = true;
    try {
      const res = await fetch("/api/drafts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: retainedIdRef.current, ...msg }),
      });
      if (!res.ok) return; // best-effort — 次の間隔で再試行
      const data = await res.json().catch(() => ({}));
      if (data?.draft?.id) {
        const firstTime = !retainedIdRef.current;
        retainedIdRef.current = data.draft.id;
        // 新規コンポーズで autosave が初めて控えを作った → 破棄時に消してよい印。
        if (firstTime && !init.draftId) autosaveOwnedRef.current = true;
        setAutosavedAt(Date.now());
      }
    } catch {
      /* best-effort — 次の間隔で再試行 */
    } finally {
      autosaveBusyRef.current = false;
    }
  }

  /**
   * 「破棄」時: autosave が新規作成した控えなら消してから閉じる（破棄の意図を尊重）。
   * 既存の下書きを開いた場合（init.draftId）や送信失敗の退避控えは、誤って消さないため残す。
   */
  function discardAndClose() {
    if (autosaveOwnedRef.current && retainedIdRef.current) void discardSavedDraft();
    onClose();
  }

  /**
   * A send/schedule attempt FAILED → auto-retain the message as a「未送信」
   * draft so it is NEVER lost, and refresh the sidebar alert. The composer
   * stays open (the caller keeps the red banner) so the user can retry at once.
   * Reuses the tracked id so repeated failures update one draft, not many.
   */
  async function retainFailedDraft(error: string) {
    try {
      const res = await fetch("/api/drafts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: retainedIdRef.current,
          ...outgoingForDraft(),
          failedSend: { error, at: new Date().toISOString() },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (data?.draft?.id) retainedIdRef.current = data.draft.id;
      onRetainedFailed?.();
    } catch {
      /* retain itself failed — content still on screen (composer stays open) */
    }
  }

  /** Build the pre-send summary + warnings and open the confirm dialog. */
  function openConfirm() {
    const msg = outgoing(); // reads editor refs — fine in an event handler
    // Only inspect the user's own writing (head), not the quoted history —
    // otherwise every reply quoting a mail about 添付 would false-warn.
    const head = editorRef.current?.getText() ?? body;
    const attachmentCount = msg.attachments?.length ?? 0;
    const warnings: string[] = [];
    if (!subject.trim()) warnings.push(t("composer.toast.subjectEmpty"));
    if (/添付|attach/i.test(head) && attachmentCount === 0) {
      warnings.push(t("composer.toast.attachMentionNoFile"));
    }
    setConfirm({
      from: fromAccount?.address
        ? `${fromAccount.label}：${fromAccount.address}`
        : (fromAccount?.label ?? account ?? ""),
      to: recipients.to,
      cc: recipients.cc,
      bcc: recipients.bcc,
      subject,
      attachmentCount,
      warnings,
    });
  }

  async function sendNow() {
    setSending(true);
    setSendError(null);
    try {
      const res = await fetchWithTimeout(
        "/api/send",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(outgoing()),
        },
        SEND_TIMEOUT_MS,
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // 送信失敗は絶対に取りこぼさない: 本文を「未送信」へ自動退避し、
        // 赤バナー（消えるalertにしない）＋サイドバーの未送信アラートで知らせる。
        const err = data.error ?? t("composer.toast.sendFailed");
        reportNet(false, "send", err); // 右上の接続ピルへ（Timeout等を可視化）
        await retainFailedDraft(err);
        setSendError(`${err}\n${t("composer.sendFailed.retained")}`);
        if (data.needsReauth) onNeedsReauth(); // 接続設定を開いて再認証へ
        setSending(false);
        return;
      }
      reportNet(true, "send"); // 送信成功＝接続は生きている
      // 送信は成功。ユーザーの目的は完了したので、ここから先（控え削除・学習記録）は
      // 絶対にクリティカルパスに置かない。以前は `await discardSavedDraft()` がここに
      // 居て、standaloneサーバの DELETE が返らないと「メールは送れたのにスピナーが
      // 永遠に回る」状態になっていた（下書きから開いた返信では必ず通る経路）。
      // 先に onSent() でタブを閉じてスピナーを止め、後片付けは best-effort で流す。
      recordWritingSample(); // editor ref を unmount 前に読む（fire-and-forget）
      void discardSavedDraft(); // 送れたら下書きは消す（失敗しても送信体験に影響させない）
      onSent("sent"); // タブを閉じる＝スピナー即停止
      // まれ: 送信OKだが送信箱への控え保存に失敗 — 黙殺せず知らせる。
      if (data.warning) alert(data.warning);
    } catch {
      // ネットワーク断等で送れたか不明 → 本文を失わないよう未送信へ退避。
      reportNet(false, "send", t("composer.toast.sendFailedNet"));
      await retainFailedDraft(t("composer.toast.sendFailedNet"));
      setSendError(
        `${t("composer.toast.sendFailedNet")}\n${t("composer.sendFailed.retained")}`,
      );
      setSending(false);
    }
  }

  async function schedule(iso: string) {
    setShowSchedule(false);
    setSending(true);
    setSendError(null);
    try {
      const res = await fetchWithTimeout(
        "/api/schedule",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: outgoing(), sendAt: iso }),
        },
        SEND_TIMEOUT_MS,
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = data.error ?? t("composer.toast.scheduleFailed");
        reportNet(false, "schedule", err);
        await retainFailedDraft(err);
        setSendError(`${err}\n${t("composer.sendFailed.retained")}`);
        if (data.needsReauth) onNeedsReauth();
        setSending(false);
        return;
      }
      reportNet(true, "schedule");
      // 予約成功。後片付けはクリティカルパスから外す（sendNow と同方針）。
      recordWritingSample(); // editor ref を unmount 前に読む（fire-and-forget）
      void discardSavedDraft(); // 予約できたら下書きは消す（best-effort）
      onSent("scheduled"); // タブを閉じる＝スピナー即停止
    } catch {
      reportNet(false, "schedule", t("composer.toast.scheduleFailedNet"));
      await retainFailedDraft(t("composer.toast.scheduleFailedNet"));
      setSendError(
        `${t("composer.toast.scheduleFailedNet")}\n${t("composer.sendFailed.retained")}`,
      );
      setSending(false);
    }
  }

  const effectiveBody = richMode ? richText : body;

  // 新規メールの「要件→AIで下書き」パネルの表示条件: 新規・AI設定あり・本文が空・
  // まだスキップしていない・生成中でない。本文が埋まれば（生成/手書き）自動で消える。
  const showComposePanel =
    init.kind === "new" &&
    aiConfigured &&
    !briefDismissed &&
    !effectiveBody.trim() &&
    !generating;

  // 下書きの自動バックアップ: 内容が「初期状態から編集された」ときだけ、一定アイドルで
  // 静かに保存する。初期状態のまま（開いただけ／AI下書きに未着手）では保存せず、下書き
  // 一覧が無駄に増えないようにする。本文入力は debounce 済みの body/richText で追従する。
  const autosaveEdited =
    effectiveBody.trim() !== (initialDraft ?? "").trim() ||
    subject.trim() !== (init.subject ?? "").trim();
  useEffect(() => {
    if (!autosaveEdited) return;
    if (sending || savingDraft || generating || busy || reviewing) return;
    const id = setTimeout(() => void autosaveNow(), AUTOSAVE_MS);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    effectiveBody,
    subject,
    recipients,
    attachments,
    autosaveEdited,
    sending,
    savingDraft,
    generating,
    busy,
    reviewing,
  ]);

  const canSend =
    !sending &&
    !generating &&
    !busy &&
    !reviewing &&
    // 転送の添付バイト取得中は送らせない。AI転送は generating で足止めされる間に
    // 取得が終わるので添付が載るが、普通転送には足止めが無く、宛先を入れて即送信
    // すると取得前に送って添付が黙って落ちていた（AI転送だけ添付が付く不具合）。
    !attaching &&
    !!effectiveBody.trim() &&
    // 件名は空でも送信可（メールの標準）。宛先と本文があれば送れる。
    looksLikeAddressList(recipients.to);

  // Save is allowed with partial content (the whole point of a draft).
  const canSaveDraft =
    !sending &&
    !savingDraft &&
    !generating &&
    !busy &&
    !reviewing &&
    // 添付取得中の下書き保存も止める。途中保存すると添付の無い転送下書きになり、
    // 再開時も添付が欠けたまま（同じ黙って落ちる問題）。取得は数秒で終わる。
    !attaching &&
    (!!effectiveBody.trim() || !!subject.trim() || !!recipients.to.trim());

  return (
    <div
      className={
        minimized
          ? "fixed bottom-4 right-4 z-40 flex w-[26rem] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-[var(--shadow)]"
          : "flex flex-1 overflow-hidden bg-bg"
      }
    >
      {minimized && (
        <div className="flex items-center gap-2 px-4 py-2.5">
          <span className="min-w-0 flex-1 truncate text-sm font-medium">
            {subject.trim() || composeTitle(init)}
          </span>
          <button
            onClick={onRestore}
            title={t("composer.restore")}
            className="grid size-7 shrink-0 place-items-center rounded-md text-fg-muted hover:bg-surface-2"
          >
            <Maximize2 className="size-4" />
          </button>
          <button
            onClick={discardAndClose}
            title={t("composer.discardClose")}
            className="grid size-7 shrink-0 place-items-center rounded-md text-fg-muted hover:bg-surface-2"
          >
            <X className="size-4" />
          </button>
        </div>
      )}
      {/* Kept mounted even when minimized (hidden) so the draft is never lost. */}
      <div className={minimized ? "hidden" : "flex flex-1 overflow-hidden"}>
        {/* Draft editor */}
        <div className="flex flex-1 flex-col">
        <div className="flex items-center gap-2 border-b border-border bg-surface px-5 py-3">
          <h2 className="shrink-0 text-sm font-semibold">{composeTitle(init)}</h2>
          {accounts.length > 0 && (
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-fg-subtle">
              <span className="shrink-0">{t("composer.from")}</span>
              {accounts.length > 1 ? (
                <select
                  value={account ?? ""}
                  onChange={(e) => setAccount(e.target.value)}
                  disabled={sending}
                  className="min-w-0 rounded-md border border-border bg-surface px-1.5 py-0.5 text-xs text-fg outline-none focus:border-accent"
                >
                  {accounts.map((a) => (
                    <option key={a.key} value={a.key}>
                      {a.address ? `${a.label}：${a.address}` : a.label}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="truncate font-medium text-fg">
                  {fromAccount?.address
                    ? `${fromAccount.label}：${fromAccount.address}`
                    : (fromAccount?.label ?? account)}
                </span>
              )}
            </span>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {onMinimize && (
              <button
                onClick={onMinimize}
                title={t("composer.minimize")}
                className="grid size-7 place-items-center rounded-md text-fg-muted hover:bg-surface-2"
              >
                <Minimize2 className="size-4" />
              </button>
            )}
            <button
              onClick={discardAndClose}
              className="grid size-7 place-items-center rounded-md text-fg-muted hover:bg-surface-2"
            >
              <X className="size-4" />
            </button>
          </div>
        </div>
        {accountChanged && (
          <div className="border-b border-border bg-amber-500/10 px-5 py-1.5 text-xs text-amber-700 dark:text-amber-400">
            {t("composer.accountChangedWarn")}
          </div>
        )}

        <div
          className="relative flex flex-1 flex-col overflow-hidden px-6 py-4"
          onDragOver={(e) => {
            if (richMode) return; // rich editor handles image drops itself
            // Only react to FILE drags — a contact/text drag must not trigger the
            // 「ここにドロップして添付」overlay（連絡先ドラッグで誤表示しない）。
            if (!e.dataTransfer.types.includes("Files")) return;
            e.preventDefault();
            if (!dragging) setDragging(true);
          }}
          onDragLeave={(e) => {
            if (richMode) return;
            // Only clear when the pointer actually leaves the composer body.
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
          }}
          onDrop={(e) => {
            if (richMode) return;
            e.preventDefault();
            setDragging(false);
            if (e.dataTransfer.files?.length) void addFiles(e.dataTransfer.files);
          }}
        >
          {dragging && !richMode && (
            <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-xl border-2 border-dashed border-accent bg-accent-soft/80 text-sm font-medium text-accent">
              {t("composer.dropToAttach")}
            </div>
          )}
          <RecipientFields values={recipients} onChange={setRecipients} disabled={sending} />
          <div className="mt-1.5 flex items-center gap-2 border-b border-border pb-2">
            <input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder={t("composer.subjectPlaceholder")}
              className="w-full bg-transparent text-base font-medium outline-none placeholder:text-fg-subtle"
            />
            <button
              type="button"
              onClick={generateSubject}
              disabled={subjectBusy || sending}
              title={t("composer.subjectAiTitle")}
              className="flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-fg-muted transition-colors hover:border-accent hover:text-accent disabled:opacity-50"
            >
              {subjectBusy ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <Sparkles className="size-3" />
              )}
              {t("composer.subjectAi")}
            </button>
          </div>

          {/* Selection action bar (plain editor only). Floated (absolute) so it
              never reflows the editor — an in-flow bar shifted the editor down
              mid-drag, making mouse/shift-click selection grab the wrong text. */}
          {selectionText && !reviewing && !generating && !richMode && (
            <div className="absolute bottom-4 left-1/2 z-20 flex max-w-[calc(100%-3rem)] -translate-x-1/2 flex-wrap items-center gap-1.5 rounded-lg border border-accent/40 bg-accent-soft px-3 py-2 text-xs shadow-lg animate-in">
              <Wand2 className="size-3.5 text-accent" />
              <span className="text-accent">{t("composer.selectionEdit")}</span>
              {(["composer.chip.polite", "composer.chip.shorter", "composer.chip.rephrase"] as const).map(
                (key) => {
                  const p = t(key);
                  return (
                    <button
                      key={key}
                      onClick={() => runSuggest(p, "selection")}
                      className="rounded-full border border-accent/40 bg-surface px-2 py-0.5 text-fg-muted hover:text-accent"
                    >
                      {p}
                    </button>
                  );
                },
              )}
              <span className="text-fg-subtle">{t("composer.orInstructRight")}</span>
            </div>
          )}

          {/* 本文は枠線＋フォーカスリングで「編集できる入力欄」と分かるように
              （枠が無いとプレビューに見えて編集できると気づかれない）。 */}
          <div className="relative mt-3 flex-1 overflow-y-auto rounded-lg border border-border px-3 py-2 transition-colors focus-within:border-accent">
            {richMode ? (
              <RichEditor
                ref={richEditorRef}
                loadHtml={richSeed}
                onChange={({ text }) => setRichText(text)}
              />
            ) : (
              <DraftEditor
                ref={editorRef}
                loadText={initialDraft}
                // AI生成中は編集ロック。生成中に書くと、流れてくる下書き
                // スナップショットが手書きを上書きして全部消えるため（完了後に編集）。
                editable={!generating}
                onChange={({ text, pending }) => {
                  setBody(text);
                  setPending(pending);
                }}
                onSelectionChange={setSelectionText}
              />
            )}
            {/* 新規メール: 要件メモ→AIで件名＋本文を作成。本文が空の間だけ表示。 */}
            {showComposePanel && (
              <div className="absolute inset-0 z-10 flex flex-col gap-2 bg-bg p-3">
                <div className="flex items-center gap-1.5 text-sm font-medium text-accent">
                  <Sparkles className="size-4" />
                  {t("composer.compose.title")}
                </div>
                <p className="text-xs text-fg-subtle">{t("composer.compose.hint")}</p>
                <textarea
                  value={briefInput}
                  onChange={(e) => setBriefInput(e.target.value)}
                  placeholder={t("composer.compose.placeholder")}
                  rows={6}
                  className="flex-1 resize-none rounded-lg border border-border bg-surface px-3 py-2 text-sm outline-none focus:border-accent"
                />
                <div className="flex items-center gap-2">
                  <button
                    onClick={composeFromBrief}
                    disabled={!briefInput.trim()}
                    className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    <Sparkles className="size-4" />
                    {t("composer.compose.generate")}
                  </button>
                  <button
                    onClick={() => setBriefDismissed(true)}
                    className="rounded-lg border border-border px-3 py-1.5 text-sm text-fg-muted transition-colors hover:bg-surface-2"
                  >
                    {t("composer.compose.skip")}
                  </button>
                </div>
              </div>
            )}
            {/* 生成開始〜初回トークンまでは全面オーバーレイ。逐次が流れ始めたら
                外して、エディタに溜まっていく下書きを見せる。 */}
            {generating && !streamingDraft && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-bg text-fg-subtle">
                <Loader2 className="size-5 animate-spin text-accent" />
                <p className="text-sm">
                  {init.kind === "new" ? t("composer.composing") : t("composer.aiDrafting")}
                </p>
                <button
                  onClick={cancelAi}
                  className="mt-1 rounded-lg border border-border px-3 py-1.5 text-xs text-fg-muted transition-colors hover:border-high hover:text-high"
                >
                  {t("composer.cancelWriteSelf")}
                </button>
              </div>
            )}
            {/* 逐次中: 本文は見せたまま、透明シールドで編集だけ止める（setContent が
                カーソルを奪うのを防ぐ）。送信ロックは generating で継続。 */}
            {generating && streamingDraft && (
              <>
                <div className="absolute inset-0 z-10 cursor-default bg-transparent" />
                <div className="absolute right-2 top-0 z-20 flex items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-1 text-xs text-accent">
                  <Loader2 className="size-3 animate-spin" /> {t("composer.aiDrafting")}
                  <button
                    onClick={cancelAi}
                    className="rounded-full px-1.5 font-medium underline-offset-2 hover:underline"
                  >
                    {t("composer.cancelShort")}
                  </button>
                </div>
              </>
            )}
            {busy && (
              <div className="absolute right-2 top-0 flex items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-1 text-xs text-accent">
                <Loader2 className="size-3 animate-spin" /> {t("composer.makingSuggestion")}
                <button
                  onClick={cancelAi}
                  title={t("composer.cancelGen")}
                  className="rounded-full px-1.5 font-medium underline-offset-2 hover:underline"
                >
                  {t("composer.cancelShort")}
                </button>
              </div>
            )}
          </div>
          {/* 引用（元メッセージ）は read-only で編集領域の外に。編集領域に引用全文を
              入れると巨大単一段落になり WKWebView で打鍵がもたつくため分離した。
              既定は畳む。送信時は outgoing() がコードで本文へ再結合する。 */}
          {!richMode && quoteText && (
            <div className="mt-2 shrink-0 text-xs">
              <button
                type="button"
                onClick={() => setShowQuote((v) => !v)}
                className="flex items-center gap-1 text-fg-muted transition-colors hover:text-fg"
              >
                <ChevronRight
                  className={`size-3.5 transition-transform ${showQuote ? "rotate-90" : ""}`}
                />
                {showQuote
                  ? t("composer.quote.hide")
                  : `${t("composer.quote.attached")} · ${quoteLineCount}${t("composer.quote.linesSuffix")}`}
              </button>
              {/* 畳んでいる間は先頭1行をゴースト表示＝「中身がある・畳んでいるだけ」と分かる。 */}
              {!showQuote && quoteGhost && (
                <div className="mt-1 truncate border-l-2 border-border py-0.5 pl-2 text-fg-subtle">
                  {quoteGhost}…
                </div>
              )}
              {showQuote && (
                <pre className="mt-1 max-h-48 select-text overflow-y-auto whitespace-pre-wrap rounded-lg border border-border bg-surface px-3 py-2 font-sans text-[13px] leading-6 text-fg-muted">
                  {quoteText}
                </pre>
              )}
            </div>
          )}
        </div>

        {sendError && (
          <div className="flex items-start gap-2 border-t border-red-500/30 bg-red-500/10 px-6 py-2 text-xs text-red-700 dark:text-red-400">
            <span className="flex-1 whitespace-pre-line">
              {t("composer.sendErrorPrefix")} {sendError}
            </span>
            <button
              onClick={() => setSendError(null)}
              className="shrink-0 rounded px-1.5 underline-offset-2 hover:underline"
            >
              {t("composer.close")}
            </button>
          </div>
        )}
        {/* Review bar OR send controls */}
        {reviewing ? (
          <div className="flex items-center gap-2 border-t border-border bg-surface px-6 py-3">
            <span className="text-sm font-medium text-accent">{pending}{t("composer.reviewCountSuffix")}</span>
            <span className="text-xs text-fg-subtle">
              {t("composer.reviewLegend")}<strong>{t("composer.mustResolveAll")}</strong>
            </span>
            <div className="ml-auto flex items-center gap-2">
              <button
                onClick={() => editorRef.current?.resolveAll("before")}
                className="rounded-lg border border-border px-3 py-1.5 text-sm text-fg-muted hover:bg-surface-2"
              >
                {t("composer.rejectAll")}
              </button>
              <button
                onClick={() => editorRef.current?.resolveAll("after")}
                className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg"
              >
                <CheckCheck className="size-4" />
                {t("composer.acceptAll")}
              </button>
            </div>
          </div>
        ) : (
          <div className="border-t border-border bg-surface">
            {(attachments.length > 0 || richMode || attaching) && (
              <div className="flex flex-wrap items-center gap-2 px-6 pt-2.5">
                <AttachmentChips items={attachments} onRemove={removeAttachment} disabled={sending} />
                {attaching && (
                  <span className="flex items-center gap-1.5 text-[11px] text-fg-subtle">
                    <Loader2 className="size-3 animate-spin" />
                    {t("composer.fwdAttaching")}
                  </span>
                )}
                {richMode && (
                  <span className="text-[11px] text-fg-subtle">
                    {t("composer.richModeHint")}
                  </span>
                )}
              </div>
            )}
            <div className="flex flex-nowrap items-center gap-1.5 px-6 py-3">
              {/* ① 作成オプション（脇役はアイコンのみ・状態は色で） */}
              <AttachmentButton onAdd={addFiles} disabled={sending} />
              {!richMode && (
                <button
                  type="button"
                  onClick={() => setHtmlSend((v) => !v)}
                  disabled={sending}
                  title={`${t("composer.htmlSend.title")}${htmlSend ? t("composer.on") : t("composer.off")}`}
                  className={`grid size-9 shrink-0 place-items-center rounded-lg border transition-colors disabled:opacity-50 ${
                    htmlSend
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-border text-fg-muted hover:border-accent hover:text-accent"
                  }`}
                >
                  <Code2 className="size-4" />
                </button>
              )}
              <button
                type="button"
                onClick={toggleRichMode}
                disabled={sending}
                title={`${t("composer.rich.title")}${richMode ? t("composer.on") : t("composer.off")}`}
                className={`grid size-9 shrink-0 place-items-center rounded-lg border transition-colors disabled:opacity-50 ${
                  richMode
                    ? "border-accent bg-accent-soft text-accent"
                    : "border-border text-fg-muted hover:border-accent hover:text-accent"
                }`}
              >
                <ImageIcon className="size-4" />
              </button>

              <div className="mx-1 h-6 w-px bg-border" />

              {/* ② 主役: 送信 */}
              <button
                onClick={openConfirm}
                disabled={!canSend}
                className="flex shrink-0 items-center gap-2 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-accent-fg shadow-sm transition-transform hover:scale-[1.02] active:scale-95 disabled:opacity-50 disabled:hover:scale-100"
              >
                {sending ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
                {t("composer.sendNow")}
              </button>
              <button
                onClick={() => setShowSchedule(true)}
                disabled={!canSend}
                title={t("composer.scheduleTitle")}
                className="flex shrink-0 items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm text-fg-muted transition-colors hover:border-accent hover:text-accent disabled:opacity-50"
              >
                <Clock className="size-4" />
                {t("composer.scheduleShort")}
              </button>

              {/* ③ 自動保存の表示 / 下書き / 破棄（右寄せ） */}
              {autosavedAt && (
                <span
                  className="ml-auto flex shrink-0 items-center gap-1 text-[11px] text-fg-subtle"
                  title={t("composer.autosaved.title")}
                >
                  <Check className="size-3 text-emerald-500" />
                  {t("composer.autosaved")}
                </span>
              )}
              <button
                onClick={saveDraft}
                disabled={!canSaveDraft}
                title={t("composer.saveDraft.title")}
                className={`${autosavedAt ? "" : "ml-auto "}flex shrink-0 items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm text-fg-muted transition-colors hover:border-accent hover:text-accent disabled:opacity-50`}
              >
                {savingDraft ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
                {t("composer.saveDraft")}
              </button>
              <button
                onClick={discardAndClose}
                title={t("composer.discard")}
                className="grid size-9 shrink-0 place-items-center rounded-lg text-fg-muted transition-colors hover:bg-surface-2 hover:text-high"
              >
                <X className="size-4" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* AI assistant rail */}
      <div className="flex w-[400px] max-w-[42vw] shrink-0 flex-col border-l border-border bg-surface-2">
        <div className="flex items-center gap-2 border-b border-border px-4 py-3">
          <div className="grid size-6 place-items-center rounded-md bg-accent text-accent-fg">
            <Sparkles className="size-3.5" />
          </div>
          <span className="text-sm font-semibold">{t("composer.aiAssistant")}</span>
          {!aiConfigured && <span className="text-[10px] text-fg-subtle">{t("composer.basicMode")}</span>}
          {/* 添削 ⇄ 相談 の切り替え（相談は本文を触らないマルチターン） */}
          <div className="ml-auto flex items-center gap-0.5 rounded-lg bg-surface p-0.5">
            {(["edit", "chat"] as const).map((mode) => (
              <button
                key={mode}
                onClick={() => setRailMode(mode)}
                className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                  railMode === mode
                    ? "bg-accent text-accent-fg"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                {t(mode === "edit" ? "composer.mode.edit" : "composer.mode.chat")}
              </button>
            ))}
          </div>
        </div>

        {railMode === "edit" ? (
          <>
        <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
          {richMode && richProposal != null && (
            <div className="space-y-2 rounded-xl border border-accent/40 bg-accent-soft/40 p-3">
              <p className="text-xs font-medium text-accent">{t("composer.aiSuggestionWhole")}</p>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-surface p-2.5 text-[13px] leading-6 text-fg/90">
                {richProposal}
              </pre>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={applyRichProposal}
                  className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg"
                >
                  <CheckCheck className="size-3.5" />
                  {t("composer.apply")}
                </button>
                <button
                  onClick={() => setRichProposal(null)}
                  className="rounded-lg border border-border px-3 py-1.5 text-xs text-fg-muted hover:bg-surface-2"
                >
                  {t("composer.reject")}
                </button>
                <span className="text-[10px] text-fg-subtle">{t("composer.applyReplace")}</span>
              </div>
            </div>
          )}
          <p className="rounded-xl bg-surface px-3 py-2.5 text-xs leading-relaxed text-fg-muted">
            {richMode
              ? t("composer.railHintRich")
              : t("composer.railHintPlain")}
          </p>

          {history.map((h) => (
            <div key={h.id} className="space-y-1">
              <div className="flex justify-end">
                <div className="max-w-[85%] rounded-2xl rounded-br-md bg-accent px-3 py-2 text-sm text-accent-fg">
                  {h.scope === "selection" && (
                    <span className="mr-1 rounded bg-white/20 px-1 text-[10px]">{t("composer.scopeRange")}</span>
                  )}
                  {h.instruction}
                </div>
              </div>
              <div className="flex items-center gap-1.5 text-xs text-fg-subtle">
                <Check className="size-3" />
                {h.count > 0 ? `${h.count}${t("composer.suggestionsMadeSuffix")}` : t("composer.noChangeShort")}
              </div>
            </div>
          ))}
          {note && <div className="text-xs text-fg-subtle">{note}</div>}
          {aiFailed && !generating && (
            <button
              onClick={regenerateAi}
              className="inline-flex items-center gap-1.5 rounded-lg border border-accent/40 bg-accent-soft px-3 py-1.5 text-xs font-medium text-accent transition-colors hover:opacity-90"
            >
              <Sparkles className="size-3.5" />
              {t("composer.regenerateAi")}
            </button>
          )}
          {trCheck && (
            <div className="rounded-lg border border-border bg-surface px-3 py-2 text-xs">
              <div className="mb-1 flex items-center gap-1.5">
                <Languages className="size-3.5 text-accent" />
                <span className="font-medium text-fg-muted">
                  {t("composer.translateCheckTitle")}
                </span>
                <button
                  onClick={() => setTrCheck(null)}
                  className="ml-auto text-fg-subtle hover:text-fg"
                  title={t("composer.close")}
                >
                  <X className="size-3" />
                </button>
              </div>
              {trCheck.error ? (
                <p className="text-high">{trCheck.error}</p>
              ) : (
                <p className="whitespace-pre-wrap leading-6 text-fg/90">
                  {trCheck.text}
                  {trCheck.loading && (
                    <span className="ml-0.5 inline-block h-3.5 w-1 animate-pulse bg-accent/60 align-text-bottom" />
                  )}
                </p>
              )}
            </div>
          )}
          {polite && !polite.loading && (
            <div className="rounded-lg border border-accent/30 bg-accent-soft/40 px-3 py-2 text-xs">
              <div className="mb-1 flex items-center gap-1.5">
                <ShieldCheck className="size-3.5 text-accent" />
                <span className="font-semibold text-accent">
                  {t("composer.review")}
                </span>
                {polite.ok && !polite.error && (
                  <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-600">
                    {t("composer.review.ok")}
                  </span>
                )}
                <button
                  onClick={() => setPolite(null)}
                  className="ml-auto text-fg-subtle hover:text-fg"
                  aria-label={t("composer.close")}
                >
                  <X className="size-3.5" />
                </button>
              </div>
              {polite.error ? (
                <p className="text-high">{polite.error}</p>
              ) : (
                <>
                  {polite.overall && (
                    <p className="text-fg-muted">{polite.overall}</p>
                  )}
                  {polite.issues && polite.issues.length > 0 && (
                    <ul className="mt-1.5 flex flex-col gap-1.5">
                      {polite.issues.map((it, i) => (
                        <li
                          key={i}
                          className="rounded-md border border-border bg-surface px-2 py-1.5"
                        >
                          {it.quote && (
                            <p className="text-[11px] text-fg-subtle">
                              「{it.quote}」
                            </p>
                          )}
                          <p className="text-fg">{it.comment}</p>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </div>
          )}
          {busy && (
            <div className="flex items-center gap-1.5 text-xs text-fg-subtle">
              <Loader2 className="size-3 animate-spin" /> {t("composer.thinking")}
            </div>
          )}
        </div>

        <div className="flex flex-wrap gap-1.5 border-t border-border px-4 py-2.5">
          {QUICK_PROMPT_KEYS.map((key) => {
            const p = t(key);
            return (
              <button
                key={key}
                onClick={() => runSuggest(p, "whole")}
                disabled={busy || generating || reviewing}
                className="rounded-full border border-border bg-surface px-2.5 py-1 text-xs text-fg-muted transition-colors hover:border-accent hover:text-accent disabled:opacity-50"
              >
                {p}
              </button>
            );
          })}
          <div className="ml-auto flex items-center gap-1.5">
            {/* 訳して確認: 書き換えず、下書きの英訳をプレビュー（海外の相手向け）。 */}
            <button
              onClick={translateCheck}
              disabled={busy || generating || reviewing || trCheck?.loading}
              className="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-2.5 py-1 text-xs font-medium text-fg-muted transition-colors hover:border-accent hover:text-accent disabled:opacity-50"
            >
              {trCheck?.loading ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <Languages className="size-3" />
              )}
              {t("composer.translateCheck")}
            </button>
            {/* 失礼チェック: 書き換えではなく、問題箇所＋理由をコメントで返す。 */}
            <button
              onClick={runReview}
              disabled={busy || generating || reviewing || polite?.loading}
              className="inline-flex items-center gap-1 rounded-full border border-accent/40 bg-accent-soft px-2.5 py-1 text-xs font-medium text-accent transition-colors hover:opacity-90 disabled:opacity-50"
            >
              {polite?.loading ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <ShieldCheck className="size-3" />
              )}
              {t("composer.review")}
            </button>
          </div>
        </div>

        <div className="border-t border-border p-3">
          <div className="mb-1.5 flex items-center justify-end">
            <label className="flex cursor-pointer items-center gap-1 text-[10px] text-fg-subtle">
              <input
                type="checkbox"
                checked={enterToSend}
                onChange={toggleEnterSend}
                className="size-3 accent-[var(--accent)]"
              />
              {t("composer.enterToSendLabel")}
            </label>
          </div>
          <div className="flex items-end gap-2 rounded-xl border border-border bg-surface px-3 py-2 focus-within:border-accent">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onCompositionStart={() => instrIme.onCompositionStart()}
              onCompositionEnd={() => instrIme.onCompositionEnd()}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                // IMEの変換を確定する Enter では送信しない（日本語入力）。
                // WKWebView は確定Enterを isComposing=false で送るため、自前の
                // 変換追跡＋keyCode229 も併用して判定する（imeEnter 参照）。
                if (instrIme.isImeConfirmEnter(e.nativeEvent)) return;
                // enterToSend: Enter=送信 / Shift+Enter=改行。
                // 既定: Shift/Cmd/Ctrl+Enter=送信 / Enter=改行。
                const send = enterToSend
                  ? !e.shiftKey
                  : e.shiftKey || e.metaKey || e.ctrlKey;
                if (send) {
                  e.preventDefault();
                  runSuggest(input, selectionText ? "selection" : "whole");
                }
              }}
              rows={3}
              placeholder={
                (richMode
                  ? t("composer.instructWholeExample")
                  : selectionText
                    ? t("composer.instructSelection")
                    : t("composer.instructWhole")) +
                (enterToSend ? t("composer.enterHintSend") : t("composer.enterHintShift"))
              }
              disabled={reviewing}
              className="max-h-48 min-h-[4.5rem] flex-1 resize-none bg-transparent text-sm outline-none placeholder:text-fg-subtle disabled:opacity-50"
            />
            <button
              onClick={() => runSuggest(input, selectionText ? "selection" : "whole")}
              disabled={busy || generating || reviewing || !input.trim()}
              className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent text-accent-fg transition-opacity disabled:opacity-40"
            >
              <ArrowUp className="size-4" />
            </button>
          </div>
        </div>
          </>
        ) : (
          <ComposerChat
            contextMessages={chatContext}
            getDraft={getDraftText}
            aiConfigured={aiConfigured}
            onApplyInstruction={
              // プレーン本文モードのみ対話適用を有効化（リッチは Phase 2）。
              richMode
                ? undefined
                : (instruction, chat) => runSuggest(instruction, "whole", chat)
            }
          />
        )}
      </div>
      </div>

      {showSchedule && (
        <ScheduleDialog onSchedule={schedule} onClose={() => setShowSchedule(false)} />
      )}
      {confirm && (
        <SendConfirmDialog
          {...confirm}
          sending={sending}
          onConfirm={() => {
            setConfirm(null);
            void sendNow();
          }}
          onClose={() => setConfirm(null)}
        />
      )}
    </div>
  );
}
