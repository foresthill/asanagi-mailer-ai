"use client";

import { useEffect, useRef, useState } from "react";
import {
  ListTodo,
  ArrowUpRight,
  Trash2,
  AlarmClock,
  FolderKanban,
  ScrollText,
  CalendarPlus,
  CalendarCheck,
  RefreshCw,
  Send,
  NotebookPen,
  MessagesSquare,
  Mail,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type {
  TodoItem,
  OpWorkPackage,
  OpProjectProgress,
  DevlogIssue,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { useI18n } from "@/lib/i18n";
import { TargetMenu } from "./TargetMenu";

const pad2 = (n: number) => String(n).padStart(2, "0");

/** ISO → <input type="date"> value（ローカル暦日, YYYY-MM-DD）。 */
function toDateVal(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** ISO → <input type="time"> value（ローカル時刻, HH:MM）。 */
function toTimeVal(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * ローカルの日付(YYYY-MM-DD)＋時刻(HH:MM) → ISO。日付が無ければ期限なし(null)。
 * 日付だけ指定して時刻が空のときは「その日の終わり(23:59)」を既定にする
 * （＝「今日中」が当日いっぱい soon(黄) のままになり、00:00 で即 overdue 化しない）。
 */
function combineDue(dateVal: string, timeVal: string): string | null {
  if (!dateVal) return null;
  const dt = new Date(`${dateVal}T${timeVal || "23:59"}`);
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toISOString();
}

/**
 * 行バッジの色判定。暦日ベース（上部の集計バッジ countDueBreakdown と同じ軸）。
 * - overdue(赤): 期限が現在より前＝時刻を過ぎた。当日でも時刻超過ならここ。
 * - soon(黄): 期限が「今日中（暦日）」かつ未経過。＝当日は黄色。
 * - later(無印): 期限が明日以降。
 * 旧実装は「現在から24時間以内」のスライド窓で、明日の午後が黄色・今日の未設定/経過が
 * 無印になり「前後がおかしい」状態だった（当日という概念が色に出ない）。
 */
function dueState(due?: string): "overdue" | "soon" | "later" | "none" {
  if (!due) return "none";
  const d = new Date(due).getTime();
  if (Number.isNaN(d)) return "none";
  if (d < Date.now()) return "overdue";
  const endOfToday = new Date();
  endOfToday.setHours(23, 59, 59, 999);
  if (d <= endOfToday.getTime()) return "soon";
  return "later";
}

/**
 * 見出し用の内訳集計: 期限切れ / 今日(暦日) / それ以降 / 期限なし。
 * "今日" は now〜当日 23:59:59 を暦日で判定（行バッジの soon=24h 判定とは別軸）。
 * Date.now() を含むためモジュール関数に閉じ込める（render 内直呼びは不純と扱われる）。
 */
function countDueBreakdown(open: TodoItem[]): {
  overdue: number;
  today: number;
  later: number;
  noDue: number;
} {
  const now = Date.now();
  const endOfToday = new Date();
  endOfToday.setHours(23, 59, 59, 999);
  const todayEnd = endOfToday.getTime();
  let overdue = 0;
  let today = 0;
  let later = 0;
  let noDue = 0;
  for (const x of open) {
    if (!x.due) {
      noDue++;
      continue;
    }
    const ms = new Date(x.due).getTime();
    if (Number.isNaN(ms)) {
      noDue++;
    } else if (ms < now) {
      overdue++;
    } else if (ms <= todayEnd) {
      today++;
    } else {
      later++;
    }
  }
  return { overdue, today, later, noDue };
}

/** Open first, sorted by due (overdue→soon→later→no-due); done last. */
function sortTodos(todos: TodoItem[]): TodoItem[] {
  const rank = (t: TodoItem) => {
    if (t.done) return 4;
    const s = dueState(t.due);
    return s === "overdue" ? 0 : s === "soon" ? 1 : s === "later" ? 2 : 3;
  };
  return [...todos].sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    // Within a group: earliest due first; no-due keeps newest-first.
    if (a.due && b.due) return +new Date(a.due) - +new Date(b.due);
    if (a.due) return -1;
    if (b.due) return 1;
    return +new Date(b.createdAt) - +new Date(a.createdAt);
  });
}

/**
 * TODO（「あとで」）ビュー: メールから印を付けたタスクを期限順に一覧。埋もれない。
 * 期限は各行で編集、チェックで完了、クリックで元メールへ。local-first。
 */
export function TodoView({
  todos,
  onOpenEmail,
  onSetDue,
  onSetNote,
  onToggleDone,
  onRemove,
  issueTargets,
  openProjectTasks,
  openProjectLoading,
  onRefreshOpenProject,
  openProjectProgress,
  openProjectProgressLoading,
  onRefreshProgress,
  devlogTasks,
  devlogLoading,
  onRefreshDevlog,
  calendarTargets,
}: {
  todos: TodoItem[];
  onOpenEmail: (id: string) => void;
  onSetDue: (id: string, due: string | null) => void;
  /** 自由メモの保存（件名だけでは分からないタスク内容を書く）。端末内のみ。 */
  onSetNote: (id: string, note: string) => void;
  onToggleDone: (id: string, done: boolean) => void;
  onRemove: (id: string) => void;
  /** 起票（work package / issue 作成）連携の宛先（OpenProject / devlog 等・設定済みのみ）。
   *  1件なら直接起票、複数なら小メニューで宛先選択。紐付け済みは isLinked で色分け。
   *  空なら起票ボタンを出さない。 */
  issueTargets?: {
    id: string;
    label: string;
    icon?: LucideIcon;
    onSend: (todo: TodoItem) => void;
    isLinked: (todo: TodoItem) => boolean;
  }[];
  /** OpenProject から pull した自分の未完了タスク（読み取り専用・連携有効時のみ）。 */
  openProjectTasks?: OpWorkPackage[];
  openProjectLoading?: boolean;
  onRefreshOpenProject?: () => void;
  /** プロジェクト進捗サマリ（読み取り専用・連携有効時のみ）。毎朝の「吸い上げ」。 */
  openProjectProgress?: OpProjectProgress | null;
  openProjectProgressLoading?: boolean;
  onRefreshProgress?: () => void;
  /** devlog から pull した未完了 issue（読み取り専用・連携有効時のみ）。 */
  devlogTasks?: DevlogIssue[];
  devlogLoading?: boolean;
  onRefreshDevlog?: () => void;
  /** カレンダー連携の宛先（Nextcloud / Google 等・設定済みのみ）。期限ありのTODOで
   *  1件なら直接登録、複数なら小メニュー。空なら追加ボタンを出さない。 */
  calendarTargets?: {
    id: string;
    label: string;
    onAdd: (todo: TodoItem) => void;
    isAdded: (todo: TodoItem) => boolean;
  }[];
}) {
  const { t } = useI18n();
  const ordered = sortTodos(todos);
  const open = todos.filter((x) => !x.done);
  const openCount = open.length;
  const dueBreakdown = countDueBreakdown(open);

  // 会話ごとに1行。この1通TODOが、同じ会話のスレッドTODO配下にあるなら、その
  // スレッド行の下にネスト表示する（＝一覧で同じ会話が重複しない）。親スレッド
  // TODOが無いこの1通TODOは、そのまま独立行で出す。
  const threadKeyOf = (x: TodoItem): string | null =>
    x.account && x.threadId ? `${x.account}/thread:${x.threadId}` : null;
  const threadTodoIds = new Set(
    ordered.filter((x) => x.kind === "thread").map((x) => x.id),
  );
  const nestedByThread = new Map<string, TodoItem[]>();
  const topLevel: TodoItem[] = [];
  for (const x of ordered) {
    if (x.kind !== "thread") {
      const parent = threadKeyOf(x);
      if (parent && threadTodoIds.has(parent)) {
        const arr = nestedByThread.get(parent) ?? [];
        arr.push(x);
        nestedByThread.set(parent, arr);
        continue;
      }
    }
    topLevel.push(x);
  }
  // 宛先メニュー（カレンダー登録 / 起票）は TargetMenu が開閉状態を内包する。
  const cals = calendarTargets ?? [];
  const issues = issueTargets ?? [];

  return (
    <div className="flex h-full flex-1 flex-col overflow-hidden bg-bg">
      <header className="flex items-center gap-2 border-b border-border bg-surface px-6 py-3.5">
        <ListTodo className="size-4 text-accent" />
        <h1 className="text-sm font-semibold">{t("nav.todo")}</h1>
        <span className="text-xs text-fg-subtle">
          {t("todo.openCount").replace("{n}", String(openCount))}
        </span>
        {openCount > 0 ? (
          <span className="ml-auto flex items-center gap-3 text-[11px] tabular-nums">
            <span
              className={cn(
                dueBreakdown.overdue > 0
                  ? "font-medium text-high"
                  : "text-fg-subtle",
              )}
            >
              {t("todo.badge.overdue")} {dueBreakdown.overdue}
            </span>
            <span
              className={cn(
                dueBreakdown.today > 0
                  ? "font-medium text-amber-600 dark:text-amber-300"
                  : "text-fg-subtle",
              )}
            >
              {t("todo.badge.today")} {dueBreakdown.today}
            </span>
            <span className="text-fg-subtle">
              {t("todo.badge.later")} {dueBreakdown.later}
            </span>
            <span className="text-fg-subtle">
              {t("todo.badge.noDue")} {dueBreakdown.noDue}
            </span>
          </span>
        ) : null}
      </header>
      <p className="border-b border-border bg-surface-2 px-6 py-2 text-[11px] text-fg-muted">
        {t("todo.intro")}
      </p>

      <div className="flex-1 overflow-y-auto px-6 py-4">
        <div className="mx-auto max-w-3xl">
          {ordered.length === 0 ? (
            <div className="grid place-items-center gap-2 py-16 text-center text-sm text-fg-subtle">
              <ListTodo className="size-8 opacity-40" />
              <p>{t("todo.empty")}</p>
            </div>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {topLevel.map((todo) => {
                const s = dueState(todo.due);
                const nested =
                  todo.kind === "thread" ? nestedByThread.get(todo.id) : undefined;
                return (
                  <li
                    key={todo.id}
                    className={cn(
                      "flex flex-col gap-2 rounded-xl border border-border bg-surface px-3.5 py-2.5",
                      todo.done && "opacity-55",
                    )}
                  >
                   <div className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      checked={!!todo.done}
                      onChange={(e) => onToggleDone(todo.id, e.target.checked)}
                      title={t("todo.done")}
                      className="size-4 shrink-0 accent-[var(--accent,#6d5ae6)]"
                    />
                    <button
                      onClick={() => onOpenEmail(todo.anchorId || todo.id)}
                      className="flex min-w-0 flex-1 flex-col items-start text-left"
                    >
                      <span
                        className={cn(
                          "flex w-full items-center gap-1.5 truncate text-sm font-medium",
                          todo.done && "line-through",
                        )}
                      >
                        {/* 単位バッジ: 会話（スレッド）か この1通か を一目で。 */}
                        {todo.kind === "thread" ? (
                          <MessagesSquare
                            className="size-3.5 shrink-0 text-accent"
                            aria-label={t("todo.unit.thread")}
                          />
                        ) : (
                          <Mail
                            className="size-3.5 shrink-0 text-fg-subtle"
                            aria-label={t("todo.unit.message")}
                          />
                        )}
                        <span className="truncate">
                          {todo.subject || t("drafts.noSubject")}
                        </span>
                        <ArrowUpRight className="size-3 shrink-0 text-fg-subtle" />
                      </span>
                      <span className="truncate text-xs text-fg-subtle">
                        {todo.fromName || todo.fromEmail || ""}
                      </span>
                    </button>
                    {/* 期限（任意）: 空欄可。overdue=赤 / soon=琥珀。 */}
                    <span
                      className={cn(
                        "flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-1 text-[11px]",
                        s === "overdue"
                          ? "border-high/40 bg-high-soft text-high"
                          : s === "soon"
                            ? "border-amber-400/50 bg-amber-100 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300"
                            : "border-border text-fg-muted",
                      )}
                      title={t("todo.due")}
                    >
                      <AlarmClock className="size-3 shrink-0" />
                      {/* 日付と時刻を分離（datetime-local は時刻入力が埋もれるため）。
                          日付を変えると時刻は現状維持、時刻を変えると日付は現状維持。
                          日付が空＝期限なし。時刻は日付が入ってから有効。 */}
                      <input
                        type="date"
                        value={toDateVal(todo.due)}
                        onChange={(e) =>
                          onSetDue(
                            todo.id,
                            combineDue(e.target.value, toTimeVal(todo.due)),
                          )
                        }
                        title={t("todo.due")}
                        className="bg-transparent text-[11px] outline-none"
                      />
                      <input
                        type="time"
                        value={toTimeVal(todo.due)}
                        disabled={!todo.due}
                        onChange={(e) =>
                          onSetDue(
                            todo.id,
                            combineDue(toDateVal(todo.due), e.target.value),
                          )
                        }
                        title={t("todo.due")}
                        className="bg-transparent text-[11px] outline-none disabled:opacity-40"
                      />
                    </span>
                    {/* カレンダー登録: 期限ありのTODOのみ。1件=直接／複数=メニュー。 */}
                    {cals.length > 0 && todo.due && (
                      <TargetMenu
                        variant="row"
                        summaryIcon={CalendarPlus}
                        summaryActiveIcon={CalendarCheck}
                        summaryLabel={t("nc.addTodo")}
                        targets={cals.map((c) => ({
                          id: c.id,
                          label: c.label,
                          icon: CalendarPlus,
                          activeIcon: CalendarCheck,
                          active: c.isAdded(todo),
                          onSelect: () => c.onAdd(todo),
                        }))}
                      />
                    )}
                    {/* 起票: 1件=当該連携アイコンで直接／複数=メニュー。 */}
                    {issues.length > 0 && (
                      <TargetMenu
                        variant="row"
                        summaryIcon={Send}
                        summaryLabel={t("issue.send")}
                        targets={issues.map((i) => ({
                          id: i.id,
                          label: i.label,
                          icon: i.icon ?? Send,
                          active: i.isLinked(todo),
                          onSelect: () => i.onSend(todo),
                        }))}
                      />
                    )}
                    <button
                      onClick={() => onRemove(todo.id)}
                      title={t("todo.remove")}
                      className="grid size-7 shrink-0 place-items-center rounded-md text-fg-subtle transition-colors hover:bg-surface-2 hover:text-high"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                   </div>
                    {/* 自由メモ: 件名だけでは分からないタスク内容を書く（端末内のみ）。 */}
                    <TodoNote
                      value={todo.note}
                      done={!!todo.done}
                      placeholder={t("todo.note.placeholder")}
                      onCommit={(v) => onSetNote(todo.id, v)}
                    />

                    {/* この会話内の「この1通だけ」TODO を配下にネスト（会話1行・重複なし）。 */}
                    {nested?.map((m) => (
                      <div
                        key={m.id}
                        className={cn(
                          "ml-7 flex items-center gap-2 border-l border-border pl-3",
                          m.done && "opacity-55",
                        )}
                      >
                        <input
                          type="checkbox"
                          checked={!!m.done}
                          onChange={(e) => onToggleDone(m.id, e.target.checked)}
                          title={t("todo.done")}
                          className="size-3.5 shrink-0 accent-[var(--accent,#6d5ae6)]"
                        />
                        <Mail className="size-3 shrink-0 text-fg-subtle" />
                        <button
                          onClick={() => onOpenEmail(m.anchorId || m.id)}
                          className={cn(
                            "flex min-w-0 flex-1 items-center gap-1 truncate text-left text-xs text-fg-muted",
                            m.done && "line-through",
                          )}
                        >
                          <span className="truncate">
                            {m.subject || t("drafts.noSubject")}
                          </span>
                          <ArrowUpRight className="size-3 shrink-0 text-fg-subtle" />
                        </button>
                        <button
                          onClick={() => onRemove(m.id)}
                          title={t("todo.remove")}
                          className="grid size-6 shrink-0 place-items-center rounded-md text-fg-subtle transition-colors hover:bg-surface-2 hover:text-high"
                        >
                          <Trash2 className="size-3" />
                        </button>
                      </div>
                    ))}
                  </li>
                );
              })}
            </ul>
          )}

          {/* OpenProject pull（読み取り専用）: 自分の未完了タスクを一覧。クリックで
              ブラウザで開く。書き込み/同期はしない。連携有効時のみ表示。 */}
          {onRefreshOpenProject && (
            <section className="mt-6">
              <div className="mb-2 flex items-center gap-2">
                <FolderKanban className="size-4 text-accent" />
                <h2 className="text-xs font-semibold">{t("op.pull.title")}</h2>
                <button
                  onClick={onRefreshOpenProject}
                  title={t("op.pull.refresh")}
                  className="grid size-6 place-items-center rounded-md text-fg-subtle hover:bg-surface-2 hover:text-fg"
                >
                  <RefreshCw
                    className={cn(
                      "size-3.5",
                      openProjectLoading && "animate-spin",
                    )}
                  />
                </button>
              </div>
              {(openProjectTasks?.length ?? 0) === 0 ? (
                <p className="rounded-lg bg-surface-2 px-3 py-2 text-[11px] text-fg-subtle">
                  {openProjectLoading
                    ? t("op.pull.loading")
                    : t("op.pull.empty")}
                </p>
              ) : (
                <ul className="flex flex-col gap-1.5">
                  {openProjectTasks!.map((wp) => (
                    <li key={wp.id}>
                      <a
                        href={wp.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex items-center gap-3 rounded-xl border border-border bg-surface px-3.5 py-2.5 hover:border-accent"
                      >
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="flex items-center gap-1.5 truncate text-sm font-medium">
                            <span className="truncate">{wp.subject}</span>
                            <ArrowUpRight className="size-3 shrink-0 text-fg-subtle" />
                          </span>
                          <span className="truncate text-xs text-fg-subtle">
                            #{wp.id}
                            {wp.type ? ` · ${wp.type}` : ""}
                            {wp.dueDate ? ` · ${wp.dueDate}` : ""}
                          </span>
                        </span>
                        {wp.status && (
                          <span className="shrink-0 rounded-md border border-border px-1.5 py-1 text-[11px] text-fg-muted">
                            {wp.status}
                          </span>
                        )}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {/* プロジェクト進捗（読み取り専用・オンデマンド）: 既定プロジェクトの
              ステータス別件数＋最近更新。毎朝ここで“今どこ”を見る。書き込みはしない。 */}
          {onRefreshProgress && (
            <section className="mt-6">
              <div className="mb-2 flex items-center gap-2">
                <FolderKanban className="size-4 text-accent" />
                <h2 className="text-xs font-semibold">
                  {t("op.progress.title")}
                </h2>
                {openProjectProgress?.projectName && (
                  <span className="truncate text-[11px] text-fg-subtle">
                    {openProjectProgress.projectName}
                  </span>
                )}
                <button
                  onClick={onRefreshProgress}
                  title={t("op.progress.refresh")}
                  className="ml-auto grid size-6 place-items-center rounded-md text-fg-subtle hover:bg-surface-2 hover:text-fg"
                >
                  <RefreshCw
                    className={cn(
                      "size-3.5",
                      openProjectProgressLoading && "animate-spin",
                    )}
                  />
                </button>
              </div>
              {!openProjectProgress ? (
                <p className="rounded-lg bg-surface-2 px-3 py-2 text-[11px] text-fg-subtle">
                  {openProjectProgressLoading
                    ? t("op.progress.loading")
                    : t("op.progress.empty")}
                </p>
              ) : (
                <div className="rounded-xl border border-border bg-surface px-3.5 py-3">
                  {/* 合計＋ステータス別の件数チップ */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded-md bg-accent-soft px-2 py-1 text-[11px] font-medium text-accent">
                      {t("op.progress.total")}: {openProjectProgress.total}
                    </span>
                    {openProjectProgress.byStatus.map((s) => (
                      <span
                        key={s.status}
                        className="rounded-md border border-border px-2 py-1 text-[11px] text-fg-muted"
                      >
                        {s.status} {s.count}
                      </span>
                    ))}
                  </div>
                  {openProjectProgress.counted <
                    openProjectProgress.total && (
                    <p className="mt-1.5 text-[10px] text-fg-subtle">
                      {t("op.progress.countedNote")}（{openProjectProgress.counted}
                      ）
                    </p>
                  )}
                  {/* 最近更新 */}
                  {openProjectProgress.recent.length > 0 && (
                    <>
                      <p className="mb-1.5 mt-3 text-[11px] font-medium text-fg-subtle">
                        {t("op.progress.recent")}
                      </p>
                      <ul className="flex flex-col gap-1.5">
                        {openProjectProgress.recent.map((wp) => (
                          <li key={wp.id}>
                            <a
                              href={wp.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-surface-2"
                            >
                              <span className="flex min-w-0 flex-1 flex-col">
                                <span className="flex items-center gap-1.5 truncate text-[13px]">
                                  <span className="truncate">{wp.subject}</span>
                                  <ArrowUpRight className="size-3 shrink-0 text-fg-subtle" />
                                </span>
                                <span className="truncate text-[10px] text-fg-subtle">
                                  #{wp.id}
                                  {wp.dueDate ? ` · ${wp.dueDate}` : ""}
                                </span>
                              </span>
                              {wp.status && (
                                <span className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] text-fg-muted">
                                  {wp.status}
                                </span>
                              )}
                            </a>
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </div>
              )}
            </section>
          )}

          {/* devlog pull（読み取り専用）: プロジェクトの未完了 issue を一覧。 */}
          {onRefreshDevlog && (
            <section className="mt-6">
              <div className="mb-2 flex items-center gap-2">
                <ScrollText className="size-4 text-accent" />
                <h2 className="text-xs font-semibold">{t("dv.pull.title")}</h2>
                <button
                  onClick={onRefreshDevlog}
                  title={t("dv.pull.refresh")}
                  className="grid size-6 place-items-center rounded-md text-fg-subtle hover:bg-surface-2 hover:text-fg"
                >
                  <RefreshCw
                    className={cn("size-3.5", devlogLoading && "animate-spin")}
                  />
                </button>
              </div>
              {(devlogTasks?.length ?? 0) === 0 ? (
                <p className="rounded-lg bg-surface-2 px-3 py-2 text-[11px] text-fg-subtle">
                  {devlogLoading ? t("dv.pull.loading") : t("dv.pull.empty")}
                </p>
              ) : (
                <ul className="flex flex-col gap-1.5">
                  {devlogTasks!.map((iss) => (
                    <li key={iss.key}>
                      <a
                        href={iss.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex items-center gap-3 rounded-xl border border-border bg-surface px-3.5 py-2.5 hover:border-accent"
                      >
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="flex items-center gap-1.5 truncate text-sm font-medium">
                            <span className="truncate">{iss.title}</span>
                            <ArrowUpRight className="size-3 shrink-0 text-fg-subtle" />
                          </span>
                          <span className="truncate text-xs text-fg-subtle">
                            {iss.key}
                            {iss.priority ? ` · ${iss.priority}` : ""}
                            {iss.dueDate ? ` · ${iss.dueDate}` : ""}
                          </span>
                        </span>
                        {iss.status && (
                          <span className="shrink-0 rounded-md border border-border px-1.5 py-1 text-[11px] text-fg-muted">
                            {iss.status}
                          </span>
                        )}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * TODO 1件の自由メモ。件名だけでは分からないタスクの中身を書く欄。
 * 端末内のみ（PATCH /api/todos）。毎打鍵では送らず、フォーカスを外した時
 * （＝変更があった時だけ）保存する。高さは内容に合わせて伸びる。
 */
function TodoNote({
  value,
  done,
  placeholder,
  onCommit,
}: {
  value?: string;
  done: boolean;
  placeholder: string;
  onCommit: (v: string) => void;
}) {
  const [text, setText] = useState(value ?? "");
  const ref = useRef<HTMLTextAreaElement>(null);

  // 外部から値が変わったら同期（別経路での更新・再読込に追従）。prop 変化を
  // レンダー中に取り込む React 公式パターン（effect で setState しない）。
  const [prevValue, setPrevValue] = useState(value);
  if (value !== prevValue) {
    setPrevValue(value);
    setText(value ?? "");
  }

  // 内容に合わせて高さを自動調整（DOM 同期なので effect が適切）。
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  const commit = () => {
    const next = text.trim();
    if (next !== (value ?? "").trim()) onCommit(next);
  };

  return (
    <div className="flex items-start gap-2 pl-7 pr-1">
      <NotebookPen className="mt-1 size-3.5 shrink-0 text-fg-subtle" />
      <textarea
        ref={ref}
        rows={1}
        value={text}
        placeholder={placeholder}
        disabled={done}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        className={cn(
          "w-full resize-none bg-transparent text-xs leading-relaxed text-fg outline-none placeholder:text-fg-subtle",
          done && "line-through",
        )}
      />
    </div>
  );
}
