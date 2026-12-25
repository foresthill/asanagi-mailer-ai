"use client";

import { type CSSProperties, useEffect, useMemo, useState } from "react";
import {
  Archive,
  Check,
  Inbox,
  Loader2,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { Email } from "@/lib/types";
import { cn } from "@/lib/utils";
import { avatarColor, displayName } from "./helpers";
import { useI18n } from "@/lib/i18n";
import { inSweepWindow, type SweepCandidate } from "@/lib/sweep-window";

type SweepAction = "keep" | "archive" | "trash" | "spam";

interface SweepItem {
  id: string;
  subject?: string;
  fromName?: string;
  fromEmail?: string;
  action: SweepAction;
  reason: string;
  source: "learned" | "heuristic" | "ai";
  /** 0–1 判定の確信度（確信度でさばく用。未提供=要判断扱い）。 */
  confidence?: number;
}

/** 確信度のティア（確信度でさばく）: auto=高確信・自動候補 / check=要確認 /
 *  human=要判断。learned は確定扱い。しきい値は控えめ（誤片付けより取りこぼし優先）。 */
type SweepTier = "auto" | "check" | "human";
function tierOf(i: SweepItem): SweepTier {
  if (i.source === "learned") return "auto";
  const c = i.confidence ?? 0;
  if (c >= 0.85) return "auto";
  if (c >= 0.6) return "check";
  return "human";
}

// setAll (header) offers the 3 safe dispositions; "spam" is per-row only —
// there is no "mark everything as spam" shortcut (too destructive).
const ACTIONS: { value: SweepAction; icon: typeof Archive }[] = [
  { value: "keep", icon: Inbox },
  { value: "archive", icon: Archive },
  { value: "trash", icon: Trash2 },
];
// Per-row selector adds 迷惑メール報告 (report as spam/phishing → learn + trash).
const ROW_ACTIONS: { value: SweepAction; icon: typeof Archive }[] = [
  ...ACTIONS,
  { value: "spam", icon: ShieldAlert },
];

/**
 * 朝の一掃 — 受信箱を開いた直後に、差出人・件名・プレビューだけの
 * 安価な一括判定で処分を提案し、各メールごとに「残す/アーカイブ/ゴミ箱」を
 * その場で振り替えてから一括実行する（受信箱が澄む朝の儀式）。本文はAIに送らない。
 */
export function SweepDialog({
  emails,
  accountLabels,
  onApply,
  onClose,
}: {
  /** Current inbox emails (list payloads — no bodies needed). */
  emails: Email[];
  /** account key → short label; non-null shows an origin badge per row (so you
   *  can tell which mailbox each mail belongs to). Null when a single account. */
  accountLabels?: Record<string, string> | null;
  /** (archiveIds, trashIds) — applied per mail. */
  onApply: (archiveIds: string[], trashIds: string[]) => Promise<void>;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const [loading, setLoading] = useState(true);
  // 開いた時点の新着だけを対象に固定する（途中で一覧が更新されても増減しない）。
  const [targets] = useState(() => emails.filter((e) => inSweepWindow(e)));
  const [items, setItems] = useState<SweepItem[]>([]);
  // 認知負荷を下げるため、1回にN件ずつ提示（確定で処理→次のN件）。30/50切替。
  const [pageSize, setPageSize] = useState(50);
  // 確定したページの累計（凪ぎ表示用）。
  const [applied, setApplied] = useState({ archive: 0, trash: 0, spam: 0 });
  /** AI推奨を初期値に、ユーザーが行ごとに上書きできる現在の処分。 */
  const [actions, setActions] = useState<Record<string, SweepAction>>({});
  const [applying, setApplying] = useState(false);
  /** 確定後の余韻: list=一覧 / sweeping=処分対象が払い出される / calm=凪いだ表示。 */
  const [phase, setPhase] = useState<"list" | "sweeping" | "calm">("list");
  const [error, setError] = useState<string | null>(null);
  /** 判定結果を1行ずつ「整えて」見せる演出用のカウンタ（表示行数）。 */
  const [revealed, setRevealed] = useState(0);
  /** AI判定が使えずキーワード判定にフォールバックした場合の注意書き。 */
  const [warning, setWarning] = useState<string | null>(null);
  /** 分割判定の残りが流れ込んでいる最中か（最初の結果は出つつ後続を待つ）。 */
  const [streaming, setStreaming] = useState(false);
  /** 朝の一凪の累計AIコスト（接続設定と同じ /api/ai/usage の sweep 分）。 */
  const [sweepCost, setSweepCost] = useState<{
    calls: number;
    inputTokens: number;
    outputTokens: number;
    estUsd?: number;
  } | null>(null);

  useEffect(() => {
    let active = true;
    // List payloads only — from/subject/snippet/date (no bodies).
    const payload: SweepCandidate[] = targets.map((e) => ({
      id: e.id,
      from: e.from,
      subject: e.subject,
      snippet: e.snippet,
      date: e.date,
    }));
    // 一括ではなく小分けにして並行判定し、届いた塊から順に表示する（大きな一括
    // 呼び出しの長い待ちを避け、非同期に結果が流れ込む体感に）。各呼び出しも軽い。
    const CHUNK = 15;
    const chunks: (typeof payload)[] = [];
    for (let i = 0; i < payload.length; i += CHUNK)
      chunks.push(payload.slice(i, i + CHUNK));

    if (chunks.length === 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setLoading(false);
      return;
    }

    let remaining = chunks.length;
    let anyWarning = false;
    let anyError = false;
    setStreaming(true);

    const finishCost = async () => {
      try {
        const u = await fetch("/api/ai/usage");
        const ud = await u.json();
        const k = (ud.byKind ?? []).find(
          (x: { kind: string }) => x.kind === "sweep",
        );
        if (active && k) setSweepCost(k);
      } catch {
        /* cost line is informational */
      }
    };

    for (const chunk of chunks) {
      (async () => {
        try {
          const res = await fetch("/api/ai/sweep", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ emails: chunk, locale }),
          });
          const data = await res.json().catch(() => ({}));
          if (!active) return;
          if (res.ok) {
            const list = (data.items ?? []) as SweepItem[];
            if (list.length) {
              setItems((prev) => [...prev, ...list]);
              setActions((prev) => ({
                ...prev,
                ...Object.fromEntries(list.map((i) => [i.id, i.action])),
              }));
            }
            if (data.warning) anyWarning = true;
          } else {
            anyError = true;
          }
        } catch {
          anyError = true;
        } finally {
          if (!active) return;
          setLoading(false); // 最初に返った塊で一覧を出す
          remaining -= 1;
          if (remaining === 0) {
            setStreaming(false);
            if (anyWarning) setWarning(t("sweep.warning"));
            // 全部失敗かつ結果ゼロのときだけエラー表示（部分成功は一覧を優先）。
            setItems((cur) => {
              if (anyError && cur.length === 0)
                setError(t("sweep.judgeFailed"));
              return cur;
            });
            void finishCost();
          }
        }
      })();
    }

    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 判定が届いたら、行を1つずつ「整えて」いく（AIが1通ずつ捌いている体感）。
  // 進行（1件ずつ現れる）は常に行い、スライド/点滅の“動き”だけ reduced-motion 時に
  // CSS 側で抑える（globals.css）。1行あたり 50–120ms、全体で ~2s 以内に収める。
  useEffect(() => {
    if (loading || error || items.length === 0) return;
    // このページ分（最大 pageSize 件）だけアニメーションで整える。
    const total = Math.min(items.length, pageSize);
    // Stagger so it reads as a wave: brisk for long lists (rows overlap the
    // 0.45s sweep), deliberate for short ones. Whole cascade stays ~≤2s.
    const step = Math.max(35, Math.min(90, Math.floor(1800 / total)));
    const timer = setInterval(() => {
      setRevealed((n) => {
        const next = n + 1;
        if (next >= total) clearInterval(timer);
        return Math.min(next, total);
      });
    }, step);
    return () => clearInterval(timer);
  }, [loading, error, items.length, pageSize]);

  const byId = useMemo(() => new Map(emails.map((e) => [e.id, e])), [emails]);

  // 処分対象が先（ゴミ箱→アーカイブ→残す）に並ぶよう、AI推奨順で一度だけ整列。
  // 手動変更（各行のセレクタ）では並べ替えない — 押した行がその場で色だけ
  // 変わり、位置は動かない。再整列すると押した瞬間に行が別グループへ飛んで
  // 「バーっと振り分け」がしづらいため（deps に actions を含めない）。
  // 同じ処分の中は受信箱と同じ新しい順（判定は塊ごとに順不同で届くため）。
  const ordered = useMemo(() => {
    const rank: Record<SweepAction, number> = {
      spam: 0,
      trash: 1,
      archive: 2,
      keep: 3,
    };
    const time = new Map(targets.map((e) => [e.id, +new Date(e.date) || 0]));
    return [...items].sort(
      (a, b) =>
        rank[a.action] - rank[b.action] ||
        (time.get(b.id) ?? 0) - (time.get(a.id) ?? 0),
    );
  }, [items, targets]);

  // いま提示している「このページ」= 残りの先頭N件。確定でこの分だけ処理し、
  // 残りが次のページになる（ぱっぱっと捌ける）。
  const pageItems = useMemo(
    () => ordered.slice(0, pageSize),
    [ordered, pageSize],
  );
  const isLastPage = items.length <= pageSize;

  // 集計は「このページ」に対して行う（フッター・一括変更の対象もこのページ）。
  const archiveCount = pageItems.filter(
    (i) => actions[i.id] === "archive",
  ).length;
  const trashCount = pageItems.filter((i) => actions[i.id] === "trash").length;
  const spamCount = pageItems.filter((i) => actions[i.id] === "spam").length;
  const actionable = archiveCount + trashCount + spamCount;
  // Cost transparency: how many actually hit the AI this run vs were free.
  const aiCount = items.filter((i) => i.source === "ai").length;
  const freeCount = items.length - aiCount;
  const usd = (n: number) =>
    n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;

  /** 「なぎ払い」演出のウォッシュ色（判定＝行の運命を色で示す）。
   *  ゴミ箱=赤 / アーカイブ=青 / 残す=無し。CSS変数 --sweep-wash に渡す。 */
  const washFor = (action: SweepAction): string =>
    action === "spam"
      ? "color-mix(in srgb, var(--high) 45%, transparent)"
      : action === "trash"
        ? "color-mix(in srgb, var(--high) 30%, transparent)"
        : action === "archive"
          ? "color-mix(in srgb, var(--accent) 26%, transparent)"
          : "transparent";

  /** このページの全行を一括で同じ処分に（ヘッダの一括ボタン）。 */
  const setAll = (action: SweepAction) =>
    setActions((prev) => ({
      ...prev,
      ...Object.fromEntries(pageItems.map((i) => [i.id, action])),
    }));

  /** このページで「from」の判定になっている行だけ、まとめて「to」へ振り替える。 */
  const convert = (from: SweepAction, to: SweepAction) =>
    setActions((prev) => {
      const next = { ...prev };
      for (const i of pageItems)
        if ((prev[i.id] ?? i.action) === from) next[i.id] = to;
      return next;
    });

  // 確信度でさばく: 高確信(auto)で片付け推奨の行数（ボタン表示の判断）。
  const trustHighCount = pageItems.filter(
    (i) => tierOf(i) === "auto" && i.action !== "keep",
  ).length;
  /** 高確信の提案だけ採用し、要確認/要判断は「残す」に倒す（確信度でさばく）。 */
  const trustHighConf = () =>
    setActions((prev) => {
      const next = { ...prev };
      for (const i of pageItems)
        next[i.id] = tierOf(i) === "auto" ? i.action : "keep";
      return next;
    });

  /** 確定: アーカイブ/ゴミ箱を実行し、表示した全件（残す含む）を判定済みに
   *  記録して閉じる → 次回以降は出さない。キャンセル（閉じる/×/背景）は
   *  何も記録せず、次回また提示される。 */
  async function apply() {
    // このページ（提示中のN件）だけを確定する。残りは次ページで。
    const page = pageItems;
    const pageIds = new Set(page.map((i) => i.id));
    const lastPage = isLastPage;
    setApplying(true);
    // 処分対象を「払い出す」演出へ（keep はその場に残る）。サーバが速くても
    // 払い出しが目に入るよう、アニメ分の最低時間を確保してから凪ぎ表示に移る。
    setPhase("sweeping");
    try {
      const archiveIds = page
        .filter((i) => actions[i.id] === "archive")
        .map((i) => i.id);
      const trashIds = page
        .filter((i) => actions[i.id] === "trash")
        .map((i) => i.id);
      // 迷惑メール報告: spam rows are trashed like any other, and additionally
      // reported (threat learning) so detectThreat flags the sender next time.
      const spamItems = page.filter((i) => actions[i.id] === "spam");
      const spamIds = spamItems.map((i) => i.id);
      const sweepAnim = new Promise((r) => setTimeout(r, 600));
      await Promise.all([
        onApply(archiveIds, [...trashIds, ...spamIds]),
        sweepAnim,
      ]);
      // One threat report per distinct spam sender (best-effort learning).
      if (spamItems.length) {
        const seen = new Set<string>();
        await Promise.all(
          spamItems.map((i) => {
            const from = i.fromEmail ?? byId.get(i.id)?.from.email;
            if (!from || seen.has(from)) return Promise.resolve();
            seen.add(from);
            return fetch(`/api/emails/${encodeURIComponent(i.id)}`, {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ reportSpam: { fromEmail: from } }),
            }).catch(() => {});
          }),
        );
      }
      try {
        await fetch("/api/sweep/reviewed", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ids: page.map((i) => i.id) }),
        });
      } catch {
        /* 記録失敗は致命的でない */
      }
      // 確定した判断を学習へ。importance（keep=normal / それ以外=low）に加え、
      // 実際に選んだ処分（archive / trash）も送る — これが無いと archive と
      // trash を区別できず、毎回「アーカイブ→ゴミ箱」を押し直すことになる。
      try {
        const signals = page
          .map((i) => {
            const from = i.fromEmail ?? byId.get(i.id)?.from.email;
            const action = actions[i.id] ?? i.action;
            // spam is trashed; record it as a trash signal (the threat report
            // above carries the spam-specific learning).
            const learnAction = action === "spam" ? "trash" : action;
            return from
              ? {
                  fromEmail: from,
                  importance: action === "keep" ? "normal" : "low",
                  action: learnAction,
                }
              : null;
          })
          .filter(Boolean);
        if (signals.length) {
          await fetch("/api/sweep/learn", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ signals }),
          });
        }
      } catch {
        /* 学習は best-effort */
      }
      // このページの処理数を累計へ（凪ぎ表示用）。
      setApplied((a) => ({
        archive: a.archive + archiveIds.length,
        trash: a.trash + trashIds.length,
        spam: a.spam + spamIds.length,
      }));
      if (lastPage) {
        // 最後のページ → 「凪いだ」余韻を見せてから閉じる。
        setPhase("calm");
        await new Promise((r) => setTimeout(r, 900));
        onClose();
      } else {
        // まだ残りがある → このページを一覧から外し、次のN件を出す（ぱっぱっと）。
        setItems((prev) => prev.filter((i) => !pageIds.has(i.id)));
        setActions((prev) => {
          const next = { ...prev };
          for (const id of pageIds) delete next[id];
          return next;
        });
        setRevealed(0);
        setPhase("list");
      }
    } catch (e) {
      // 処分に失敗したら一覧へ戻し、理由を出す（勝手に閉じない）。
      setPhase("list");
      setError(
        e instanceof Error
          ? `${t("sweep.applyFailed")}: ${e.message}`
          : t("sweep.applyFailed"),
      );
    } finally {
      setApplying(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-surface shadow-[var(--shadow)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-5 py-3.5">
          <div className="grid size-7 place-items-center rounded-lg bg-accent text-accent-fg">
            <Sparkles className="size-4" />
          </div>
          <div className="flex flex-col leading-tight">
            <h2 className="text-sm font-semibold">
              {t("nav.sweep")}{" "}
              <span className="text-[10px] font-normal text-fg-subtle">
                {t("sweep.subtitle")}
              </span>
            </h2>
            <span className="text-[11px] text-fg-subtle">
              {t("sweep.desc")}
            </span>
          </div>
          <button
            onClick={onClose}
            className="ml-auto grid size-7 place-items-center rounded-md text-fg-muted hover:bg-surface-2"
          >
            <X className="size-4" />
          </button>
        </div>

        {/* min-h-0 is required: without it a flex child grows past the
            container and pushes the footer (確定) out of view. */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {loading ? (
            <div className="flex flex-col items-center gap-2 py-12 text-fg-subtle">
              <Loader2 className="size-5 animate-spin text-accent" />
              <p className="text-sm">
                {t("sweep.judging").replace("{n}", String(targets.length))}
              </p>
            </div>
          ) : error ? (
            <p className="py-10 text-center text-sm text-high">{error}</p>
          ) : items.length === 0 ? (
            <p className="py-10 text-center text-sm text-fg-subtle">
              {t("sweep.calmEmpty")}
            </p>
          ) : phase === "calm" ? (
            <div className="animate-calm flex flex-col items-center gap-2 py-16 text-center">
              <span className="text-4xl">🌊</span>
              <p className="text-sm font-medium text-fg">
                {t("sweep.done.title")}
              </p>
              <p className="text-[11px] text-fg-subtle">
                {t("sweep.done.detail")
                  .replace("{archive}", String(applied.archive))
                  .replace("{trash}", String(applied.trash))}
                {applied.spam > 0 &&
                  t("sweep.spamClause").replace("{n}", String(applied.spam))}
              </p>
            </div>
          ) : (
            <>
              {warning && (
                <p className="mb-2 rounded-lg border border-amber-300/50 bg-amber-50 px-3 py-2 text-[11px] text-amber-700 dark:border-amber-300/30 dark:bg-amber-400/10 dark:text-amber-300">
                  {warning}
                </p>
              )}
              {/* コスト透明性: 何通がAIに行ったか・本文は送っていないこと・累計額。 */}
              <div className="mb-2 rounded-lg border border-border bg-surface-2 px-3 py-2 text-[11px] leading-relaxed text-fg-muted">
                {t("sweep.cost.main").replace("{n}", String(aiCount))}
                {freeCount > 0 &&
                  ` ${t("sweep.cost.free").replace("{n}", String(freeCount))}`}
                {sweepCost && (
                  <>
                    {" "}
                    {t("sweep.cost.total").replace(
                      "{calls}",
                      sweepCost.calls.toLocaleString(),
                    )}
                    {typeof sweepCost.estUsd === "number"
                      ? t("sweep.cost.approx").replace(
                          "{usd}",
                          usd(sweepCost.estUsd),
                        )
                      : ""}
                    <span className="text-fg-subtle">
                      {t("sweep.cost.detail")}
                    </span>
                  </>
                )}
              </div>
              {/* 一括変更 */}
              <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] text-fg-subtle">
                <span className="flex items-center gap-2">
                  {t("sweep.setAll")}
                  {ACTIONS.map((a) => (
                    <button
                      key={a.value}
                      onClick={() => setAll(a.value)}
                      className="rounded-md border border-border px-2 py-0.5 hover:border-accent hover:text-accent"
                    >
                      {t(`sweep.action.${a.value}`)}
                    </button>
                  ))}
                </span>
                {/* 振り替え: 推奨はアーカイブ多めだが実際は大半を削除したい運用向け */}
                {archiveCount > 0 && (
                  <button
                    onClick={() => convert("archive", "trash")}
                    title={t("sweep.convertToTrash.title")}
                    className="flex items-center gap-1 rounded-md border border-border px-2 py-0.5 hover:border-high hover:text-high"
                  >
                    <Archive className="size-3" />→<Trash2 className="size-3" />
                    {t("sweep.convertToTrash").replace(
                      "{n}",
                      String(archiveCount),
                    )}
                  </button>
                )}
                {trashCount > 0 && (
                  <button
                    onClick={() => convert("trash", "archive")}
                    title={t("sweep.convertToArchive.title")}
                    className="flex items-center gap-1 rounded-md border border-border px-2 py-0.5 hover:border-accent hover:text-accent"
                  >
                    <Trash2 className="size-3" />→<Archive className="size-3" />
                    {t("sweep.convertToArchive").replace(
                      "{n}",
                      String(trashCount),
                    )}
                  </button>
                )}
                {/* 確信度でさばく: 高確信の提案だけ採用し、要確認/要判断は「残す」に倒す
                    → 実行すると確信の高い片付けだけが走る（不確かな分は人が後で判断）。 */}
                {trustHighCount > 0 && (
                  <button
                    onClick={trustHighConf}
                    title={t("sweep.trustHigh.title")}
                    className="flex items-center gap-1 rounded-md border border-accent/60 px-2 py-0.5 text-accent hover:bg-accent-soft"
                  >
                    <Sparkles className="size-3" />
                    {t("sweep.trustHigh").replace("{n}", String(trustHighCount))}
                  </button>
                )}
              </div>
              <div className="flex flex-col gap-0.5">
                {pageItems.slice(0, revealed).map((i) => {
                  const mail = byId.get(i.id);
                  // Prefer the fields the API echoed back; fall back to the
                  // local list, then (last resort) nothing — never the raw id.
                  const sender =
                    i.fromName ||
                    i.fromEmail ||
                    (mail ? displayName(mail.from) : "");
                  const subject = i.subject ?? mail?.subject ?? "";
                  const cur = actions[i.id] ?? i.action;
                  const tier = tierOf(i);
                  // どのメールアカウント（gmail / imap 等）のメールかを示すバッジ。
                  const acct = mail?.account;
                  const acctLabel =
                    accountLabels && acct
                      ? (accountLabels[acct] ?? acct)
                      : null;
                  return (
                    <div
                      key={i.id}
                      // Wash color = the verdict AT reveal (the animation plays
                      // once on mount, showing how this mail was dealt).
                      // Wash color follows the CURRENT disposition (so a manual
                      // archive→trash change sweeps out in the right color).
                      style={{ "--sweep-wash": washFor(cur) } as CSSProperties}
                      className={cn(
                        "flex items-center gap-2.5 rounded-lg px-2.5 py-1.5",
                        // reveal on first show; on 確定, actionable rows 払い出し.
                        phase === "sweeping" && cur !== "keep"
                          ? "animate-sweep-out"
                          : phase === "list"
                            ? "animate-sweep-reveal"
                            : "",
                        cur === "keep" ? "opacity-55" : "",
                      )}
                    >
                      <span className="flex min-w-0 flex-1 flex-col">
                        {/* 1行目: 差出人＋件名（長い件名でも崩れないよう truncate）。 */}
                        <span className="flex items-baseline gap-2">
                          <span className="max-w-[45%] shrink-0 truncate text-xs font-medium">
                            {sender || t("sweep.unknownSender")}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-xs text-fg-muted">
                            {subject}
                          </span>
                        </span>
                        {/* 2行目: 判定理由 ・ 日付 ・ アカウント（小さく・次の行に逃がす）。 */}
                        <span className="mt-0.5 flex items-center gap-2 text-[10px] text-fg-subtle">
                          <span
                            className={cn(
                              "shrink-0 rounded-full px-1.5 py-px text-[9px] font-medium",
                              tier === "auto"
                                ? "bg-accent-soft text-accent"
                                : tier === "check"
                                  ? "bg-surface-2 text-fg-muted"
                                  : "bg-high-soft text-high",
                            )}
                            title={t(`sweep.tier.${tier}.title`)}
                          >
                            {t(`sweep.tier.${tier}`)}
                          </span>
                          <span className="min-w-0 truncate">{i.reason}</span>
                          {mail?.date && (
                            <span className="shrink-0 tabular-nums">
                              {new Date(mail.date).toLocaleString(undefined, {
                                month: "numeric",
                                day: "numeric",
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                            </span>
                          )}
                          {acctLabel && (
                            <span
                              className="flex max-w-[110px] shrink-0 items-center gap-1 rounded-full border border-border bg-surface-2 px-1.5 py-px text-[9px] text-fg-muted"
                              title={t("sweep.account").replace(
                                "{label}",
                                acctLabel,
                              )}
                            >
                              <span
                                className="size-1.5 rounded-full"
                                style={{ background: avatarColor(acct ?? "") }}
                              />
                              <span className="truncate">{acctLabel}</span>
                            </span>
                          )}
                        </span>
                      </span>
                      {/* 4択セグメント: 残す / アーカイブ / ゴミ箱 / 迷惑 */}
                      <span className="flex shrink-0 items-center overflow-hidden rounded-lg border border-border">
                        {ROW_ACTIONS.map((a) => {
                          const on = cur === a.value;
                          return (
                            <button
                              key={a.value}
                              onClick={() =>
                                setActions((prev) => ({
                                  ...prev,
                                  [i.id]: a.value,
                                }))
                              }
                              title={t(`sweep.action.${a.value}`)}
                              className={cn(
                                "flex items-center gap-1 px-2 py-1 text-[11px] transition-colors",
                                on
                                  ? a.value === "spam"
                                    ? "bg-high text-white ring-1 ring-inset ring-white/40"
                                    : a.value === "trash"
                                      ? "bg-high text-white"
                                      : a.value === "archive"
                                        ? "bg-accent text-accent-fg"
                                        : "bg-surface-2 text-fg"
                                  : a.value === "spam"
                                    ? "text-high/70 hover:bg-high-soft hover:text-high"
                                    : "text-fg-subtle hover:bg-surface-2",
                              )}
                            >
                              <a.icon className="size-3" />
                              {on && (
                                <span>{t(`sweep.action.${a.value}`)}</span>
                              )}
                            </button>
                          );
                        })}
                      </span>
                    </div>
                  );
                })}
              </div>
              {(revealed < pageItems.length || streaming) && (
                <p className="mt-1.5 flex items-center justify-center gap-1.5 text-[11px] text-fg-subtle">
                  <Sparkles className="size-3 animate-pulse text-accent" />
                  {streaming
                    ? t("sweep.tidying.streaming").replace(
                        "{n}",
                        String(items.length),
                      )
                    : t("sweep.tidying.progress")
                        .replace("{revealed}", String(revealed))
                        .replace("{total}", String(pageItems.length))}
                </p>
              )}
            </>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-t border-border px-5 py-3">
          <button
            onClick={onClose}
            title={t("sweep.skip.title")}
            className="rounded-lg px-3 py-2 text-sm text-fg-muted hover:bg-surface-2"
          >
            {t("sweep.skip")}
          </button>
          {/* 1回に出す件数（認知負荷を下げる）。残りが多い時だけ切替を見せる。 */}
          {phase === "list" && !loading && items.length > 30 && (
            <span className="flex items-center gap-1 text-[11px] text-fg-subtle">
              {t("sweep.pageSize")}
              {[30, 50].map((n) => (
                <button
                  key={n}
                  onClick={() => {
                    setPageSize(n);
                    setRevealed(0);
                  }}
                  className={cn(
                    "rounded-md border px-1.5 py-0.5",
                    pageSize === n
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-border hover:border-accent hover:text-accent",
                  )}
                >
                  {n}
                </button>
              ))}
            </span>
          )}
          <span className="text-[11px] text-fg-subtle">
            {t("sweep.summary")
              .replace("{archive}", String(archiveCount))
              .replace("{trash}", String(trashCount))
              .replace("{keep}", String(pageItems.length - actionable))}
            {spamCount > 0 &&
              t("sweep.spamClause").replace("{n}", String(spamCount))}
            {!isLastPage && (
              <span className="ml-1 text-fg-subtle">
                {t("sweep.remaining").replace("{n}", String(items.length))}
              </span>
            )}
          </span>
          <button
            onClick={apply}
            disabled={loading || applying || items.length === 0}
            title={t("sweep.apply.title")}
            className="ml-auto flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-accent-fg shadow-sm hover:opacity-90 disabled:opacity-50"
          >
            {applying ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <Check className="size-4" />
            )}
            {isLastPage ? t("sweep.apply") : t("sweep.applyPage")}
          </button>
        </div>
      </div>
    </div>
  );
}
