"use client";

import { useState } from "react";
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Inbox,
  Sunrise,
  Send,
  Star,
  UserCheck,
  ShieldAlert,
  Trash2,
  Sparkles,
  Clock,
  Settings,
  PanelTop,
  PanelRight,
  Layers,
  AtSign,
  SquarePen,
  Users,
  ListChecks,
  ListFilter,
  ListTodo,
  FileText,
  ScrollText,
  FolderKanban,
  Blocks,
  Activity,
  TriangleAlert,
} from "lucide-react";
import type { FolderView } from "@/lib/types";
import { cn } from "@/lib/utils";
import { AiStatusChip } from "./AiStatusChip";
import { StorageMeter, type StorageInfo } from "./StorageMeter";
import { ThemeToggle } from "./ThemeToggle";
import { ColorPreset } from "./ColorPreset";
import { LanguageSwitcher } from "./LanguageSwitcher";
import { useI18n } from "@/lib/i18n";
import type { AccountInfo } from "@/lib/email/accounts";

// label はロケール別に t(`folder.${key}`) で解決する。
const FOLDERS: { key: FolderView; icon: typeof Inbox }[] = [
  { key: "inbox", icon: Inbox },
  { key: "vip", icon: UserCheck },
  { key: "starred", icon: Star },
  { key: "sent", icon: Send },
  { key: "archived", icon: Archive },
  { key: "junk", icon: ShieldAlert },
  { key: "trashed", icon: Trash2 },
];

export function Sidebar({
  folder,
  counts,
  scheduledCount,
  draftsCount,
  failedDraftsCount,
  failedScheduledCount,
  todosCount,
  overdueTodosCount,
  emailConfigured,
  accounts,
  account,
  storage,
  view,
  onSelect,
  onSelectAccountFolder,
  onOpenSettings,
  onOpenScheduled,
  onOpenDrafts,
  onOpenSweep,
  onCompose,
  onSelectView,
  layout,
  onSetLayout,
  tabsEnabled,
  onSetTabsEnabled,
}: {
  folder: FolderView;
  counts: Partial<Record<FolderView, number>>;
  scheduledCount: number;
  draftsCount: number;
  /** 送信/予約に失敗して「未送信」になっている件数（事故防止の警告バッジ）。 */
  failedDraftsCount: number;
  failedScheduledCount: number;
  /** 未完了 TODO 件数（サイドバーのバッジ・総数）。 */
  todosCount: number;
  /** うち期限切れの件数（赤バッジで先頭に出す・0なら非表示）。 */
  overdueTodosCount: number;
  /** メール接続済みか（最初に必要な必須設定）。AIはあくまで任意の二次設定。 */
  emailConfigured: boolean;
  accounts: AccountInfo[];
  account: string; // "all" or an account key
  storage: StorageInfo | null;
  view:
    | "mail"
    | "contacts"
    | "triage"
    | "ailog"
    | "projects"
    | "todo"
    | "integrations"
    | "rules"
    | "logs"
    | "drafts"
    | "scheduled";
  onSelect: (f: FolderView) => void;
  onSelectView: (
    v:
      | "mail"
      | "contacts"
      | "triage"
      | "ailog"
      | "projects"
      | "todo"
      | "integrations"
      | "rules"
      | "logs",
  ) => void;
  /** Pick an account AND folder together (folders nested per account). */
  onSelectAccountFolder: (key: string, f: FolderView) => void;
  onOpenSettings: () => void;
  onOpenScheduled: () => void;
  onOpenDrafts: () => void;
  onOpenSweep: () => void;
  onCompose: () => void;
  /** 画面レイアウト: classic=左右(一覧|本文) / geek=上下(件名上・本文下)。 */
  layout: "classic" | "geek";
  onSetLayout: (l: "classic" | "geek") => void;
  /** 作業タブ機能の ON/OFF（OFF=作業タブ常に1枚＝従来のシングルペイン）。 */
  tabsEnabled: boolean;
  onSetTabsEnabled: (on: boolean) => void;
}) {
  const { t } = useI18n();
  // Account groups: "すべて（統合）" + each account. Folders hang under each.
  const groups = [
    { key: "all", label: t("account.all"), icon: Layers },
    ...accounts.map((a) => ({
      key: a.key,
      label: a.address ?? a.label,
      icon: AtSign,
    })),
  ];
  // Which account groups are expanded. Start with the active one (＋統合) open.
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set([account, "all"]),
  );
  const toggleGroup = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  // 送信/予約に失敗して相手に届いていないメールの合計。0 のときは何も出さない。
  const unsentTotal = failedDraftsCount + failedScheduledCount;

  // フッタの「表示設定」(レイアウト/タブ/テーマ/色/言語) の折りたたみ。頻繁に触らない
  // ので収納できるように。端末ごとのUI都合なので localStorage に保持（既定=開）。
  const DISPLAY_OPEN_KEY = "asanagi:sidebar-display-open";
  const [displayOpen, setDisplayOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem(DISPLAY_OPEN_KEY) !== "0";
    } catch {
      return true;
    }
  });
  const toggleDisplay = () =>
    setDisplayOpen((v) => {
      const next = !v;
      try {
        localStorage.setItem(DISPLAY_OPEN_KEY, next ? "1" : "0");
      } catch {
        /* private mode / blocked storage: keep in-memory only */
      }
      return next;
    });

  return (
    <aside className="flex w-56 shrink-0 flex-col gap-1 overflow-y-auto border-r border-border bg-surface-2 px-3 py-4">
      <div className="mb-4 flex items-center gap-2 px-2">
        <div className="grid size-7 place-items-center rounded-lg bg-accent text-accent-fg">
          <Sparkles className="size-4" />
        </div>
        <div className="flex flex-col leading-none">
          <span className="text-sm font-semibold tracking-tight">Asanagi</span>
          <span className="mt-0.5 text-[10px] text-fg-subtle">朝凪</span>
        </div>
      </div>

      <button
        onClick={onCompose}
        title={t("sidebar.compose.title")}
        className="mb-2 flex items-center justify-center gap-2 rounded-xl bg-accent px-3 py-2.5 text-sm font-medium text-accent-fg shadow-sm transition-transform hover:scale-[1.01] active:scale-95"
      >
        <SquarePen className="size-4" />
        {t("sidebar.compose")}
      </button>

      {/* 送信に失敗した（＝相手に届いていない）メールは、どのフォルダを見ていても
          目に入るよう、作成ボタン直下に常時この警告を出す。ログは見に行かせない。
          クリックで該当の下書き（なければ予約送信）へ飛ぶ。 */}
      {unsentTotal > 0 && (
        <button
          onClick={failedDraftsCount > 0 ? onOpenDrafts : onOpenScheduled}
          title={t("sidebar.unsent.title")}
          className="mb-2 flex items-center gap-2 rounded-xl border border-high/50 bg-high-soft px-3 py-2 text-sm font-medium text-high transition-colors hover:bg-high/20"
        >
          <TriangleAlert className="size-4 shrink-0" />
          <span className="flex-1 text-left">{t("sidebar.unsent")}</span>
          <span className="rounded-full bg-high px-1.5 text-xs font-semibold tabular-nums text-white">
            {unsentTotal}
          </span>
        </button>
      )}

      <nav className="flex flex-col gap-0.5">
        {accounts.length > 1
          ? // 複数アカウント: フォルダを各アカウント配下に入れ子（開閉トグル）
            groups.map((g) => {
              const open = expanded.has(g.key);
              const GroupIcon = g.icon;
              const activeGroup = view === "mail" && account === g.key;
              return (
                <div key={g.key}>
                  <button
                    onClick={() => toggleGroup(g.key)}
                    aria-expanded={open}
                    title={g.label}
                    className={cn(
                      "group flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 transition-colors",
                      activeGroup
                        ? "text-fg"
                        : "text-fg-muted hover:bg-surface hover:text-fg",
                    )}
                  >
                    <ChevronRight
                      className={cn(
                        "size-3.5 shrink-0 text-fg-subtle transition-transform",
                        open && "rotate-90",
                      )}
                    />
                    <GroupIcon
                      className={cn(
                        "size-4 shrink-0",
                        activeGroup && "text-accent",
                      )}
                    />
                    <span className="flex-1 truncate text-left text-[13px]">
                      {g.label}
                    </span>
                  </button>
                  {open && (
                    <div className="mb-1 ml-3 flex flex-col gap-0.5 border-l border-border pl-1.5">
                      {FOLDERS.map(({ key, icon: Icon }) => {
                        const active =
                          view === "mail" &&
                          account === g.key &&
                          folder === key;
                        // counts are only valid for the currently-loaded account.
                        const count =
                          account === g.key ? counts[key] : undefined;
                        return (
                          <button
                            key={key}
                            onClick={() => onSelectAccountFolder(g.key, key)}
                            className={cn(
                              "group flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-[13px] transition-colors",
                              active
                                ? "bg-accent-soft font-medium text-fg"
                                : "text-fg-muted hover:bg-surface hover:text-fg",
                            )}
                          >
                            <Icon
                              className={cn("size-4", active && "text-accent")}
                            />
                            <span className="flex-1 text-left">
                              {t(`folder.${key}`)}
                            </span>
                            {count ? (
                              <span className="text-xs tabular-nums text-fg-subtle">
                                {count}
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })
          : // 単一アカウント: フォルダをそのまま並べる（従来どおり）
            FOLDERS.map(({ key, icon: Icon }) => {
              const active = view === "mail" && folder === key;
              const count = counts[key];
              return (
                <button
                  key={key}
                  onClick={() => onSelect(key)}
                  className={cn(
                    "group flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors",
                    active
                      ? "bg-accent-soft font-medium text-fg"
                      : "text-fg-muted hover:bg-surface hover:text-fg",
                  )}
                >
                  <Icon className={cn("size-4", active && "text-accent")} />
                  <span className="flex-1 text-left">{t(`folder.${key}`)}</span>
                  {count ? (
                    <span className="text-xs tabular-nums text-fg-subtle">
                      {count}
                    </span>
                  ) : null}
                </button>
              );
            })}
        <div className="my-1 border-t border-border" />
        <button
          onClick={() => onSelectView("contacts")}
          className={cn(
            "group flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors",
            view === "contacts"
              ? "bg-accent-soft font-medium text-fg"
              : "text-fg-muted hover:bg-surface hover:text-fg",
          )}
        >
          <Users
            className={cn("size-4", view === "contacts" && "text-accent")}
          />
          <span className="flex-1 text-left">{t("nav.contacts")}</span>
        </button>
        <button
          onClick={() => onSelectView("rules")}
          title={t("nav.rules.title")}
          className={cn(
            "group flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors",
            view === "rules"
              ? "bg-accent-soft font-medium text-fg"
              : "text-fg-muted hover:bg-surface hover:text-fg",
          )}
        >
          <ListFilter
            className={cn("size-4", view === "rules" && "text-accent")}
          />
          <span className="flex-1 text-left">{t("nav.rules")}</span>
        </button>
        <button
          onClick={() => onSelectView("projects")}
          title={t("nav.projects.title")}
          className={cn(
            "group flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors",
            view === "projects"
              ? "bg-accent-soft font-medium text-fg"
              : "text-fg-muted hover:bg-surface hover:text-fg",
          )}
        >
          <FolderKanban
            className={cn("size-4", view === "projects" && "text-accent")}
          />
          <span className="flex-1 text-left">{t("nav.projects")}</span>
        </button>
        <button
          onClick={() => onSelectView("todo")}
          title={t("nav.todo.title")}
          className={cn(
            "group flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors",
            view === "todo"
              ? "bg-accent-soft font-medium text-fg"
              : "text-fg-muted hover:bg-surface hover:text-fg",
          )}
        >
          <ListTodo
            className={cn("size-4", view === "todo" && "text-accent")}
          />
          <span className="flex-1 text-left">{t("nav.todo")}</span>
          {todosCount ? (
            <span className="flex items-center gap-1">
              {overdueTodosCount > 0 ? (
                <span
                  className="rounded-full bg-high-soft px-1.5 text-xs font-medium tabular-nums text-high"
                  title={t("todo.badge.overdue")}
                >
                  {overdueTodosCount}
                </span>
              ) : null}
              <span className="rounded-full bg-accent-soft px-1.5 text-xs tabular-nums text-accent">
                {todosCount}
              </span>
            </span>
          ) : null}
        </button>
        <button
          onClick={() => onSelectView("triage")}
          title={t("nav.triage.title")}
          className={cn(
            "group flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors",
            view === "triage"
              ? "bg-accent-soft font-medium text-fg"
              : "text-fg-muted hover:bg-surface hover:text-fg",
          )}
        >
          <ListChecks
            className={cn("size-4", view === "triage" && "text-accent")}
          />
          <span className="flex-1 text-left">{t("nav.triage")}</span>
        </button>
        <button
          onClick={() => onSelectView("ailog")}
          title={t("nav.ailog.title")}
          className={cn(
            "group flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors",
            view === "ailog"
              ? "bg-accent-soft font-medium text-fg"
              : "text-fg-muted hover:bg-surface hover:text-fg",
          )}
        >
          <ScrollText
            className={cn("size-4", view === "ailog" && "text-accent")}
          />
          <span className="flex-1 text-left">{t("nav.ailog")}</span>
        </button>
        <button
          onClick={() => onSelectView("integrations")}
          title={t("nav.integrations.title")}
          className={cn(
            "group flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors",
            view === "integrations"
              ? "bg-accent-soft font-medium text-fg"
              : "text-fg-muted hover:bg-surface hover:text-fg",
          )}
        >
          <Blocks
            className={cn("size-4", view === "integrations" && "text-accent")}
          />
          <span className="flex-1 text-left">{t("nav.integrations")}</span>
        </button>
        <button
          onClick={() => onSelectView("logs")}
          title={t("nav.logs.title")}
          className={cn(
            "group flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors",
            view === "logs"
              ? "bg-accent-soft font-medium text-fg"
              : "text-fg-muted hover:bg-surface hover:text-fg",
          )}
        >
          <Activity
            className={cn("size-4", view === "logs" && "text-accent")}
          />
          <span className="flex-1 text-left">{t("nav.logs")}</span>
        </button>
      </nav>

      <div className="mt-2 border-t border-border pt-2">
        <button
          onClick={onOpenSweep}
          title={t("nav.sweep.title")}
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-fg-muted transition-colors hover:bg-surface hover:text-fg"
        >
          <Sunrise className="size-4" />
          <span className="flex-1 text-left">{t("nav.sweep")}</span>
        </button>
        <button
          onClick={onOpenDrafts}
          title={t("nav.drafts.title")}
          className={cn(
            "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors",
            view === "drafts"
              ? "bg-accent-soft font-medium text-fg"
              : "text-fg-muted hover:bg-surface hover:text-fg",
          )}
        >
          <FileText
            className={cn("size-4", view === "drafts" && "text-accent")}
          />
          <span className="flex-1 text-left">{t("nav.drafts")}</span>
          {failedDraftsCount ? (
            <span
              title={t("sidebar.unsent.title")}
              className="rounded-full bg-high px-1.5 text-xs font-semibold tabular-nums text-white"
            >
              {failedDraftsCount}
            </span>
          ) : null}
          {draftsCount ? (
            <span className="rounded-full bg-accent-soft px-1.5 text-xs tabular-nums text-accent">
              {draftsCount}
            </span>
          ) : null}
        </button>
        <button
          onClick={onOpenScheduled}
          title={t("nav.scheduled.title")}
          className={cn(
            "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors",
            view === "scheduled"
              ? "bg-accent-soft font-medium text-fg"
              : "text-fg-muted hover:bg-surface hover:text-fg",
          )}
        >
          <Clock
            className={cn("size-4", view === "scheduled" && "text-accent")}
          />
          <span className="flex-1 text-left">{t("nav.scheduled")}</span>
          {failedScheduledCount ? (
            <span
              title={t("sidebar.unsent.title")}
              className="rounded-full bg-high px-1.5 text-xs font-semibold tabular-nums text-white"
            >
              {failedScheduledCount}
            </span>
          ) : null}
          {scheduledCount ? (
            <span className="rounded-full bg-accent-soft px-1.5 text-xs tabular-nums text-accent">
              {scheduledCount}
            </span>
          ) : null}
        </button>
      </div>

      <div className="mt-auto flex flex-col gap-1">
        <StorageMeter storage={storage} />
        {/* 今どのAIに繋がっているかを常時表示（オンプレは死活も）。クリックで接続設定。 */}
        <div className="px-2">
          <AiStatusChip onOpenSettings={onOpenSettings} />
        </div>
        <div className="px-2">
          {/* 最初に必要なのはメール接続。ここが未設定のときだけ警告色で促す。
              AI(BYOK)は任意の二次設定なので、未設定でも警告は出さない
              （以前は AI未設定を主ブロッカーのように見せて誤解を招いていた）。 */}
          <button
            onClick={onOpenSettings}
            title={t("settings.title")}
            className={cn(
              "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-xs transition-colors",
              emailConfigured
                ? "text-fg-subtle hover:bg-surface hover:text-fg"
                : "bg-high-soft text-high hover:opacity-90",
            )}
          >
            <span
              className={cn(
                "size-1.5 rounded-full",
                emailConfigured ? "bg-emerald-500" : "bg-high",
              )}
            />
            <span className="flex-1 text-left">
              {emailConfigured
                ? t("settings.aiConnected")
                : t("settings.emailNotSet")}
            </span>
            <Settings className="size-3.5" />
          </button>
          {/* 「表示設定」= レイアウト/タブ/テーマ/色/言語 の折りたたみ見出し。収納できる。 */}
          <button
            onClick={toggleDisplay}
            aria-expanded={displayOpen}
            className="mt-1 flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-[10px] text-fg-subtle transition-colors hover:bg-surface hover:text-fg"
          >
            {displayOpen ? (
              <ChevronDown className="size-3" />
            ) : (
              <ChevronRight className="size-3" />
            )}
            <span className="flex-1 text-left">{t("settings.display.section")}</span>
          </button>
          {displayOpen && (
          <div>
          {/* 表示切替: 左右(一覧|本文) / 上下(件名を上・本文を下) のセグメント。 */}
          <div className="mt-1 flex items-center gap-1.5 px-0.5 pt-1">
            <span className="shrink-0 text-[10px] text-fg-subtle">
              {t("view.label")}
            </span>
            <div className="flex flex-1 rounded-lg border border-border p-0.5">
              <button
                onClick={() => onSetLayout("classic")}
                aria-pressed={layout === "classic"}
                title={t("view.classic.title")}
                className={cn(
                  "flex flex-1 items-center justify-center gap-1 rounded-md px-1.5 py-1 text-[11px] transition-colors",
                  layout === "classic"
                    ? "bg-accent-soft font-medium text-accent"
                    : "text-fg-subtle hover:text-fg",
                )}
              >
                <PanelRight className="size-3" />
                {t("view.classic")}
              </button>
              <button
                onClick={() => onSetLayout("geek")}
                aria-pressed={layout === "geek"}
                title={t("view.geek.title")}
                className={cn(
                  "flex flex-1 items-center justify-center gap-1 rounded-md px-1.5 py-1 text-[11px] transition-colors",
                  layout === "geek"
                    ? "bg-accent-soft font-medium text-accent"
                    : "text-fg-subtle hover:text-fg",
                )}
              >
                <PanelTop className="size-3" />
                {t("view.geek")}
              </button>
            </div>
          </div>
          {/* 作業タブ ON/OFF: OFF は「作業タブ常に1枚」＝従来のシングルペイン。 */}
          <div className="mt-1 flex items-center gap-1.5 px-0.5">
            <span className="shrink-0 text-[10px] text-fg-subtle">
              {t("tabs.label")}
            </span>
            <div className="flex flex-1 rounded-lg border border-border p-0.5">
              <button
                onClick={() => onSetTabsEnabled(true)}
                aria-pressed={tabsEnabled}
                title={t("tabs.on.title")}
                className={cn(
                  "flex flex-1 items-center justify-center rounded-md px-1.5 py-1 text-[11px] transition-colors",
                  tabsEnabled
                    ? "bg-accent-soft font-medium text-accent"
                    : "text-fg-subtle hover:text-fg",
                )}
              >
                {t("tabs.on")}
              </button>
              <button
                onClick={() => onSetTabsEnabled(false)}
                aria-pressed={!tabsEnabled}
                title={t("tabs.off.title")}
                className={cn(
                  "flex flex-1 items-center justify-center rounded-md px-1.5 py-1 text-[11px] transition-colors",
                  !tabsEnabled
                    ? "bg-accent-soft font-medium text-accent"
                    : "text-fg-subtle hover:text-fg",
                )}
              >
                {t("tabs.off")}
              </button>
            </div>
          </div>
          {/* テーマ切替: システム(OS追従) / ライト / ダーク。 */}
          <ThemeToggle />
          {/* テーマ色: アイリス(標準) / 朝凪(エメラルドブルー) / レトロ(セピア)。 */}
          <ColorPreset />
          {/* 言語切替: 社内展開向け（日/英/仏/中）。 */}
          <LanguageSwitcher />
          </div>
          )}
        </div>
      </div>
    </aside>
  );
}
