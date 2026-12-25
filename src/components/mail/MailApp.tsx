"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderKanban, ScrollText, Settings } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type {
  Email,
  EmailAddress,
  FolderView,
  Importance,
  MailboxState,
  SavedDraft,
  ContactColor,
  ContactLabel,
  ContactMeta,
  MailRule,
  TodoItem,
  OpWorkPackage,
  OpProjectProgress,
  DevlogIssue,
} from "@/lib/types";
import { AiStatusChip } from "./AiStatusChip";
import { ConnectionStatusChip } from "./ConnectionStatusChip";
import { reportNet } from "@/lib/net-health";
import {
  fetchWithTimeout,
  takeOver,
  CLASSIFY_TIMEOUT_MS,
  CACHE_FETCH_TIMEOUT_MS,
  LIST_FETCH_TIMEOUT_MS,
  OPEN_FETCH_TIMEOUT_MS,
} from "@/lib/fetch-timeout";
import { Sidebar } from "./Sidebar";
import { EmailList } from "./EmailList";
import { EmailReader } from "./EmailReader";
import { ResizeHandle } from "./ResizeHandle";
import { ReplyComposer } from "./ReplyComposer";
import { WorkTabStrip } from "./WorkTabStrip";
import { useWorkTabs, type WorkTab } from "./useWorkTabs";
import { ConnectionsSettings } from "./ConnectionsSettings";
import { IntegrationsView } from "./IntegrationsView";
import { ScheduledPanel } from "./ScheduledPanel";
import { DraftsPanel } from "./DraftsPanel";
import { ContactsView } from "./ContactsView";
import { RulesView, type RuleDraft } from "./RulesView";
import { resolveRuleColor } from "@/lib/rules";
import { TriageView } from "./TriageView";
import { LogView } from "./LogView";
import { AiLogView } from "./AiLogView";
import { ProjectsView } from "./ProjectsView";
import { TodoView } from "./TodoView";
import { SweepDialog } from "./SweepDialog";
import type { StorageInfo } from "./StorageMeter";
import type { AccountInfo } from "@/lib/email/accounts";
import {
  buildCompose,
  composeInitFromMailto,
  composeTitle,
  greetTargetOf,
  type ComposeAI,
  type ComposeInit,
  type ComposeKind,
  type RecipientMeta,
} from "./compose";
import { buildRows } from "./threadList";
import { useI18n } from "@/lib/i18n";
import {
  emailThreadTodoId,
  isEmailOnTodo,
  splitTodoKeys,
  threadTodoId,
} from "@/lib/todo-keys";
import { getSweepAutoMode, sweepAutoAllowed } from "@/lib/sweep-prefs";
import { inSweepWindow } from "@/lib/sweep-window";
import {
  fireNotification,
  getMailNotify,
  getImportantOnly,
  notify,
} from "@/lib/notify-prefs";
import type { GroupAxis } from "./EmailList";
import type { SearchDigest } from "@/app/api/ai/search-digest/route";

/** スレッド表示（1会話=1行）の永続化キー。既定はON。 */
const GROUPING_PREF_KEY = "asanagi:list-grouping";
/** グループ化軸（なし/アカウント別/送信者別）の永続化キー。 */
const GROUP_AXIS_KEY = "asanagi:list-group-axis";

function loadGroupingPref(): boolean {
  if (typeof window === "undefined") return true;
  return localStorage.getItem(GROUPING_PREF_KEY) !== "off";
}

function loadGroupAxis(): GroupAxis {
  if (typeof window === "undefined") return "none";
  const v = localStorage.getItem(GROUP_AXIS_KEY);
  return v === "account" || v === "sender" ? v : "none";
}

/** 一覧ペイン幅（ドラッグで可変・px）の永続化キーと既定値。 */
const LIST_WIDTH_KEY = "asanagi:list-width";
const DEFAULT_LIST_WIDTH = 384;
function loadListWidth(): number {
  if (typeof window === "undefined") return DEFAULT_LIST_WIDTH;
  const n = Number(localStorage.getItem(LIST_WIDTH_KEY));
  return Number.isFinite(n) && n >= 300 && n <= 680 ? n : DEFAULT_LIST_WIDTH;
}

/** geekレイアウトで一覧(上)の高さ（ドラッグで可変・px）。 */
const LIST_HEIGHT_KEY = "asanagi:list-height";
const DEFAULT_LIST_HEIGHT = 260;
function loadListHeight(): number {
  if (typeof window === "undefined") return DEFAULT_LIST_HEIGHT;
  const n = Number(localStorage.getItem(LIST_HEIGHT_KEY));
  return Number.isFinite(n) && n >= 140 && n <= 700 ? n : DEFAULT_LIST_HEIGHT;
}

/** 画面レイアウト: classic=一覧(左)｜本文(右) / geek=一覧(上)｜本文(下)。 */
const LAYOUT_KEY = "asanagi:layout";
type Layout = "classic" | "geek";
function loadLayout(): Layout {
  if (typeof window === "undefined") return "classic";
  return localStorage.getItem(LAYOUT_KEY) === "geek" ? "geek" : "classic";
}

/** 作業タブ機能の ON/OFF（既定 ON）。OFF は「作業タブ常に1枚」＝従来のシングルペイン挙動。 */
const TABS_KEY = "asanagi:tabs-enabled";
function loadTabsEnabled(): boolean {
  if (typeof window === "undefined") return true;
  return localStorage.getItem(TABS_KEY) !== "off";
}

/** Tab label for a composer: its subject if any, else the kind label. */
function tabTitleForCompose(init: ComposeInit): string {
  return init.subject?.trim() || composeTitle(init);
}

/** Tab label for an opened email: subject, else sender, else a fallback. */
function tabTitleForEmail(e: Email): string {
  return e.subject?.trim() || e.from?.name || e.from?.email || "メール";
}

/**
 * Union two renderings of the same conversation (cache paint + live revalidate)
 * so no message is lost. The live IMAP thread() matches one References root, so
 * it can MISS members the local cache holds (shattered sub-roots, an archived
 * copy the server search skipped). Replacing with live would make those vanish
 * from the conversation even though they're real; merging keeps them.
 *
 * Keyed by account+Message-ID (fallback id). The LIVE copy wins on overlap — it
 * carries the freshest folder/read state — while cache-only messages are kept.
 * Returned oldest-first (the order ThreadView renders).
 */
function mergeThreadMessages(cache: Email[], live: Email[]): Email[] {
  const keyOf = (m: Email) => `${m.account ?? ""}\n${m.messageId || m.id}`;
  // An optimistic `pending:` sent row (written at send time) carries a different
  // Message-ID than the real server copy (lolipop SMTP rewrites it), so plain
  // keying keeps BOTH → the sent mail appears twice. The live fetch is the
  // authoritative server view (cachedThread already reconciled pending↔real on
  // the server). So a `pending:` row may be shown only while it still appears in
  // live (real copy not yet synced); once live drops it, a stale cache snapshot
  // must not resurrect it. (#555 の続き・ユーザー報告「送信メールが2通のこる」)
  const isPending = (m: Email) => {
    const acc = m.account ?? "";
    const rawId = acc && m.id.startsWith(`${acc}/`) ? m.id.slice(acc.length + 1) : m.id;
    return rawId.startsWith("pending:");
  };
  const livePendingKeys = new Set(live.filter(isPending).map(keyOf));
  const byKey = new Map<string, Email>();
  for (const m of cache) {
    // Only drop stale pending rows when live actually returned something — an
    // empty live result must not nuke an optimistic send we haven't synced yet.
    if (live.length > 0 && isPending(m) && !livePendingKeys.has(keyOf(m))) continue;
    byKey.set(keyOf(m), m);
  }
  for (const m of live) byKey.set(keyOf(m), m); // live overrides cache on overlap
  return [...byKey.values()].sort(
    (a, b) => +new Date(a.date) - +new Date(b.date),
  );
}

export function MailApp({
  aiConfigured,
  emailConfigured,
}: {
  aiConfigured: boolean;
  emailConfigured: boolean;
}) {
  // Current UI language — sent to AI routes so user-facing output (importance
  // reasons, digests, project summaries) is written in the user's language.
  const { locale, t } = useI18n();
  const [folder, setFolder] = useState<FolderView>("inbox");
  // "mail" = folders; "contacts" = auto-derived address book (mini-CRM).
  const [view, setView] = useState<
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
    | "scheduled"
  >("mail");
  // 「このメールからルールを作成」でエディタを初期値付きで開くための下書き。
  const [ruleDraft, setRuleDraft] = useState<RuleDraft | null>(null);
  // "all" = unified inbox across accounts; otherwise a single account key.
  const [account, setAccount] = useState("all");
  const [accounts, setAccounts] = useState<AccountInfo[]>([]);
  const [storage, setStorage] = useState<StorageInfo | null>(null);
  const [aiOk, setAiOk] = useState(aiConfigured);
  const [showSettings, setShowSettings] = useState(false);
  // 下書き・予約送信は受信箱と同じく作業カラム内のビュー（view === "drafts"/"scheduled"）。
  // モーダルではないので showDrafts/showScheduled の state は持たない。
  const [showSweep, setShowSweep] = useState(false);
  // Auto-open the morning sweep at most once per session (and 12h via storage).
  const sweepPrompted = useRef(false);
  const [emails, setEmails] = useState<Email[]>([]);
  // Latest list, read (not depended on) by mutateState so it can map the
  // archived/trashed ids back to their senders for learning.
  const emailsRef = useRef<Email[]>([]);
  useEffect(() => {
    emailsRef.current = emails;
  }, [emails]);
  // Current folder/account, mirrored for effects that must re-fetch the list
  // WITHOUT re-running whenever folder/account change (that path is already
  // covered by the [folder, account] effect). Used by the "revalidate on return
  // to the list / on window focus" effects below so they fire only on their own
  // trigger and read the live folder/account from here.
  const folderRef = useRef(folder);
  const accountRef = useRef(account);
  useEffect(() => {
    folderRef.current = folder;
    accountRef.current = account;
  }, [folder, account]);
  // Mirror of the loaded conversation, so selectEmail can repaint instantly from
  // an already-loaded thread member (same-thread tab switch) without waiting for
  // a cache round-trip (otherwise the previous mail — the 検索結果 — lingers).
  const threadRef = useRef<Email[] | null>(null);
  // Cache-wide search (all accounts & folders); null = not searching.
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<Email[] | null>(null);
  /** True when the last search request failed (vs genuinely 0 hits) — so the UI
   *  shows an error instead of a misleading「該当なし」when the server errors. */
  const [searchError, setSearchError] = useState(false);
  // 検索モード: keyword=そのまま一覧 / ai=ヒット群から経緯をAIがまとめる。
  const [searchMode, setSearchMode] = useState<"keyword" | "ai">("keyword");
  // AI検索の経緯（要約＋時系列＋要点＋根拠メール）。"loading"/"error"/結果/null。
  const [searchDigest, setSearchDigest] = useState<
    "loading" | "error" | SearchDigest | null
  >(null);
  // Gmail-style flat conversation rows (docs/04 §1.6); off = 1 mail = 1 row.
  // SSR-safe default; persisted value applied after mount (see effect below) —
  // reading localStorage during init causes a hydration mismatch.
  const [grouping, setGrouping] = useState(true);
  // Section grouping axis (none / by account / by sender domain). Same SSR-safe
  // pattern: default here, persisted value applied post-hydration.
  const [groupAxis, setGroupAxis] = useState<GroupAxis>("none");
  // Bulk selection — keyed by row representative id; actions apply to every
  // mail of each checked conversation row.
  const [checked, setChecked] = useState<Set<string>>(new Set());
  // UI layout prefs. Initialised to SSR-safe defaults; the persisted values are
  // applied after mount (below) — reading localStorage during init would make
  // the server HTML and first client render disagree (hydration mismatch).
  // classic = 一覧(左)｜本文(右)・幅可変 / geek = 一覧(上)｜本文(下)・高さ可変。
  const [layout, setLayout] = useState<Layout>("classic");
  // 作業タブ機能の ON/OFF（既定 ON）。OFF は作業タブ常に1枚＝従来のシングルペイン。
  const [tabsEnabled, setTabsEnabled] = useState(true);
  const [listWidth, setListWidth] = useState<number>(DEFAULT_LIST_WIDTH); // classic: 一覧の幅
  const [listHeight, setListHeight] = useState<number>(DEFAULT_LIST_HEIGHT); // geek: 一覧の高さ
  useEffect(() => {
    // Apply persisted prefs on the client only (post-hydration).
    /* eslint-disable react-hooks/set-state-in-effect */
    setLayout(loadLayout());
    setTabsEnabled(loadTabsEnabled());
    setListWidth(loadListWidth());
    setListHeight(loadListHeight());
    setGrouping(loadGroupingPref());
    setGroupAxis(loadGroupAxis());
    /* eslint-enable react-hooks/set-state-in-effect */
  }, []);
  // geek レイアウトの上下分割コンテナ（高さ上限を実寸から算出するため）。
  const geekSplitRef = useRef<HTMLDivElement>(null);
  const resizeList = useCallback((deltaX: number) => {
    setListWidth((w) => {
      const next = Math.min(680, Math.max(300, w + deltaX));
      try {
        localStorage.setItem(LIST_WIDTH_KEY, String(next));
      } catch {
        /* private mode — width just won't persist */
      }
      return next;
    });
  }, []);
  const resizeListHeight = useCallback((deltaY: number) => {
    setListHeight((h) => {
      // 上限は固定 px ではなく分割コンテナの実高さから算出し、下ペイン(本文)を
      // 細く残すだけ＝ほぼ畳める所まで一覧を広げられるようにする（Mac メール風）。
      // コンテナ未測定時のフォールバックは画面高から概算。
      const container =
        geekSplitRef.current?.clientHeight ??
        (typeof window !== "undefined" ? window.innerHeight - 160 : 900);
      const maxH = Math.max(200, container - 64); // 本文を ~64px 残す（ハンドルは掴める）
      const next = Math.min(maxH, Math.max(140, h + deltaY));
      try {
        localStorage.setItem(LIST_HEIGHT_KEY, String(next));
      } catch {
        /* private mode — height just won't persist */
      }
      return next;
    });
  }, []);
  const setLayoutMode = useCallback((next: Layout) => {
    setLayout(next);
    try {
      localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      /* private mode — preference just won't stick */
    }
  }, []);
  const setTabsMode = useCallback((next: boolean) => {
    setTabsEnabled(next);
    try {
      localStorage.setItem(TABS_KEY, next ? "on" : "off");
    } catch {
      /* private mode — preference just won't stick */
    }
    // OFF にしても既存タブは閉じない（下書き保全）。ストリップは隠れ、次に開く時に
    // makeRoomIfSingle が1枚へ畳む（作成中があれば破棄確認）。
  }, []);
  const [loading, setLoading] = useState(true);
  /** Live revalidation in flight — drives the "更新中…" indicator even after the
   *  cache has painted (stale-while-revalidate), so 更新 gives visible feedback. */
  const [refreshing, setRefreshing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selected, setSelected] = useState<Email | null>(null);
  // 本文を再取得中（selectEmail の cache→live 差し替え待ち）。旧本文は出したまま
  // EmailReader 上端に不定長バーを出し、「更新されない」ように見える問題を解消。
  const [readerLoading, setReaderLoading] = useState(false);
  const [thread, setThread] = useState<Email[] | null>(null);
  useEffect(() => {
    threadRef.current = thread;
  }, [thread]);
  const threadToken = useRef(0);
  // 現在ロード済みの会話キー（{account}/{threadId}）。同じスレッド内の別メールへ
  // タブ切替したとき、会話を一旦 null に落として再取得する churn を避ける判定に使う。
  const loadedThreadKey = useRef<string | null>(null);
  // Open work surfaces (opened mail + in-progress drafts) live as tabs. A
  // compose tab stays mounted while hidden so its draft is never lost, and a
  // sent/half-written message is always one click away in the strip.
  const {
    tabs,
    activeId,
    activeTab,
    openReader,
    renameReader,
    openCompose: openComposeTab,
    closeTab,
    closeAll: closeAllTabs,
    activate: activateTab,
    clearActive,
    goBack: tabsGoBack,
    goForward: tabsGoForward,
    canBack: tabsCanBack,
    canForward: tabsCanForward,
  } = useWorkTabs();
  // The compose tabs (all mounted so their drafts survive tab/view switches).
  const composeTabs = tabs.filter(
    (tb): tb is Extract<WorkTab, { kind: "compose" }> => tb.kind === "compose",
  );
  // True while a composer occupies the work area (replaces the old `replying`
  // + `!composeMinimized` guards). A reader tab or no tab → false.
  const composerActive = activeTab?.kind === "compose";
  const replying = composerActive;
  // 単一モード（タブOFF）: 新しい作業面を開く前に既存を1枚も残さず閉じる＝常に1枚。
  // 作成中（未送信）があれば従来どおり破棄確認し、キャンセルなら開かない。stable な
  // コールバックにするため、OFFか/作成中かは ref 経由で読む（開く経路の再生成を防ぐ）。
  const singleModeRef = useRef({ off: false, hasCompose: false });
  const makeRoomIfSingle = useCallback((): boolean => {
    const { off, hasCompose } = singleModeRef.current;
    if (!off) return true;
    if (
      hasCompose &&
      !window.confirm("作成中のメールを破棄しますか？（まだ送信されていません）")
    )
      return false;
    closeAllTabs();
    return true;
  }, [closeAllTabs]);
  const startCompose = (init: ComposeInit) => {
    if (!makeRoomIfSingle()) return;
    openComposeTab(init, tabTitleForCompose(init));
  };
  // Live ref so the mount-once mailto listener always calls the current closure
  // without re-subscribing each render (mirrors singleModeRef below).
  const startComposeRef = useRef(startCompose);
  useEffect(() => {
    startComposeRef.current = startCompose;
  });
  useEffect(() => {
    singleModeRef.current = {
      off: !tabsEnabled,
      hasCompose: composeTabs.length > 0,
    };
  });
  const [classifying, setClassifying] = useState(false);
  const [counts, setCounts] = useState<Partial<Record<FolderView, number>>>({});
  const [scheduledCount, setScheduledCount] = useState(0);
  const [draftsCount, setDraftsCount] = useState(0);
  // 送信/予約に失敗して「未送信」になっているメールの件数（サイドバーの警告）。
  // 送信失敗は絶対に取りこぼさないための主たる可視化（ログは見に行かせない）。
  const [failedDraftsCount, setFailedDraftsCount] = useState(0);
  const [failedScheduledCount, setFailedScheduledCount] = useState(0);
  // Unsent drafts left untouched for 3+ days — inbox aged-draft reminder.
  const [agedDraftCount, setAgedDraftCount] = useState(0);
  // 実際の下書き一覧（メールから「続きを書く」で呼び出す・一覧に📝を出すため）。
  const [drafts, setDrafts] = useState<SavedDraft[]>([]);
  // Email ids that have a private note (自分用メモ) — for the list 📝 badge.
  const [noteIds, setNoteIds] = useState<Set<string>>(new Set());
  // Contact labels (重要取引先/迷惑) — resolved from the contacts store for badges.
  const [contactMeta, setContactMeta] = useState<ContactMeta[]>([]);
  const [rules, setRules] = useState<MailRule[]>([]);
  // TODO（「あとで」）— メールをタスク化。ローカル保存、期限＋アプリ内リマインド。
  const [todos, setTodos] = useState<TodoItem[]>([]);
  // OpenProject 連携が設定済みか（送信ボタンの表示切替）。
  const [opEnabled, setOpEnabled] = useState(false);
  // OpenProject から pull した自分の未完了タスク（読み取り専用・TODO画面に表示）。
  const [opTasks, setOpTasks] = useState<OpWorkPackage[]>([]);
  const [opTasksLoading, setOpTasksLoading] = useState(false);
  // プロジェクト進捗サマリ（読み取り専用・TODO画面下部）。
  const [opProgress, setOpProgress] = useState<OpProjectProgress | null>(null);
  const [opProgressLoading, setOpProgressLoading] = useState(false);
  // 開いているメール/スレッドに紐づく WP（起票先の“今の状態”を本文に出す＝双方向）。
  const [opLink, setOpLink] = useState<OpWorkPackage | null>(null);
  const opLinkToken = useRef(0);
  // 起票直後に本文チップを引き直すためのトリガ（カウンタを増やすと effect が再実行）。
  const [opLinkRefresh, setOpLinkRefresh] = useState(0);
  // devlog 連携（MCP経由）。OpenProject と同型。
  const [devlogEnabled, setDevlogEnabled] = useState(false);
  const [devlogTasks, setDevlogTasks] = useState<DevlogIssue[]>([]);
  const [devlogTasksLoading, setDevlogTasksLoading] = useState(false);
  // Nextcloud 連携（CalDAV）。TODO の期限をカレンダー予定として登録。
  const [nextcloudEnabled, setNextcloudEnabled] = useState(false);
  // Google カレンダー連携（既存 Gmail OAuth 再利用）。TODO 期限→予定。
  const [gcalEnabled, setGcalEnabled] = useState(false);
  // Obsidian 連携（ローカル vault への Markdown 書き出し）。設定済みなら本文に保存ボタン。
  const [obsidianEnabled, setObsidianEnabled] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const classifyToken = useRef(0);
  const selectToken = useRef(0);
  // Set by openEmail when the USER explicitly opens a mail, so selectEmail only
  // auto-follows the list to that mail's folder for real opens — NOT when the
  // reader-sync effect re-selects a fallback tab after closing one (e.g. archive
  // closing the open reader → focus a previously-open 送信済み tab would otherwise
  // yank the list to 送信箱).
  const explicitOpenRef = useRef<string | null>(null);

  const loadStorage = useCallback(async () => {
    try {
      const res = await fetch("/api/storage");
      setStorage(await res.json());
    } catch {
      /* meter is non-critical */
    }
  }, []);

  const loadDraftsCount = useCallback(async () => {
    try {
      const res = await fetch("/api/drafts");
      const data = await res.json();
      const list = (data.drafts ?? []) as SavedDraft[];
      setDraftsCount(list.length);
      setFailedDraftsCount(list.filter((d) => d.failedSend).length);
      setDrafts(list);
      const agedBefore = Date.now() - 3 * 24 * 60 * 60 * 1000;
      setAgedDraftCount(
        list.filter((d) => new Date(d.updatedAt).getTime() < agedBefore).length,
      );
    } catch {
      /* count badge is non-critical */
    }
  }, []);

  const loadNoteIds = useCallback(async () => {
    try {
      const res = await fetch("/api/notes");
      const data = await res.json();
      setNoteIds(new Set<string>(data.ids ?? []));
    } catch {
      /* note indicator is non-critical */
    }
  }, []);

  const loadContactMeta = useCallback(async () => {
    try {
      const res = await fetch("/api/contacts/meta");
      const data = await res.json();
      setContactMeta((data.entries ?? []) as ContactMeta[]);
    } catch {
      /* label badges are non-critical */
    }
  }, []);

  // Resolve a contact's label: person override → company(domain) default.
  const contactLabel = useCallback(
    (email?: string): ContactLabel | undefined => {
      if (!email) return undefined;
      const e = email.toLowerCase();
      const at = e.lastIndexOf("@");
      const dom = at >= 0 ? e.slice(at + 1) : "";
      const person = contactMeta.find(
        (m) => m.scope === "person" && m.key.toLowerCase() === e,
      );
      if (person?.label) return person.label;
      const domain = contactMeta.find(
        (m) => m.scope === "domain" && m.key.toLowerCase() === dom,
      );
      return domain?.label;
    },
    [contactMeta],
  );
  // メール仕分けルール（Mac メール風 Rules）。保存すると全メールへライブ反映。
  const loadRules = useCallback(async () => {
    try {
      const res = await fetch("/api/rules");
      const data = await res.json();
      setRules((data.rules ?? []) as MailRule[]);
    } catch {
      /* rules are non-critical — fall back to contact colors */
    }
  }, []);

  // 差出人の色分け（最小 Rules）。person 指定 > domain 既定、で解決。
  const contactColor = useCallback(
    (email?: string): ContactColor | undefined => {
      if (!email) return undefined;
      const e = email.toLowerCase();
      const at = e.lastIndexOf("@");
      const dom = at >= 0 ? e.slice(at + 1) : "";
      const person = contactMeta.find(
        (m) => m.scope === "person" && m.key.toLowerCase() === e,
      );
      if (person?.color) return person.color;
      const domain = contactMeta.find(
        (m) => m.scope === "domain" && m.key.toLowerCase() === dom,
      );
      return domain?.color;
    },
    [contactMeta],
  );
  // ルール評価による行の色（件名/宛先/添付も見る）。上から先勝ち。マッチ無しは
  // undefined を返し、呼び出し側（EmailList）が差出人の連絡先色へフォールバック。
  const ruleColor = useCallback(
    (e: Email): ContactColor | undefined => resolveRuleColor(e, rules),
    [rules],
  );
  // 開いているメールの差出人ドメインを初期条件にしてルール作成画面へ。件名を名前に。
  const createRuleFromEmail = useCallback((e: Email) => {
    const at = e.from.email.lastIndexOf("@");
    const domain = at >= 0 ? e.from.email.slice(at + 1) : e.from.email;
    setRuleDraft({
      name: e.from.name || domain,
      conditions: [{ field: "from", op: "domainIs", value: domain }],
    });
    setView("rules");
  }, []);

  // ── TODO（「あとで」）───────────────────────────────────────────────
  const loadTodos = useCallback(async () => {
    try {
      const res = await fetch("/api/todos");
      const data = await res.json();
      setTodos((data.todos ?? []) as TodoItem[]);
    } catch {
      /* todos are non-critical */
    }
  }, []);

  // Add/remove the open mail as a TODO（reader「あとで」toggle）。
  // TODO アイテムを組み立てる。kind="thread" なら会話まるごと（既定）、
  // "message" ならこの1通だけ。スレッド未取得のメールは message にフォールバック。
  const makeTodoItem = (
    email: Email,
    kind: "thread" | "message",
    extra?: Partial<TodoItem>,
  ): TodoItem => {
    const threadKey = emailThreadTodoId(email);
    const asThread = kind === "thread" && threadKey;
    return {
      id: asThread ? threadKey : email.id,
      kind: asThread ? "thread" : "message",
      account: email.account,
      threadId: email.threadId,
      anchorId: asThread ? email.id : undefined,
      subject: email.subject,
      fromName: email.from.name,
      fromEmail: email.from.email,
      date: email.date,
      createdAt: new Date().toISOString(),
      ...extra,
    };
  };

  const addTodoItem = async (item: TodoItem, toast: string) => {
    setTodos((list) =>
      list.some((x) => x.id === item.id) ? list : [...list, item],
    );
    showToast(toast);
    try {
      await fetch("/api/todos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ item }),
      });
    } catch {
      /* optimistic */
    }
  };

  const removeTodoById = async (id: string, toast: string) => {
    setTodos((list) => list.filter((x) => x.id !== id));
    showToast(toast);
    try {
      await fetch(`/api/todos?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
    } catch {
      /* optimistic */
    }
  };

  // 既定のトグル＝会話（スレッド）単位。スレッドが無いメールは1通単位になる。
  const toggleTodo = async (email: Email) => {
    const item = makeTodoItem(email, "thread");
    if (todos.some((x) => x.id === item.id)) {
      await removeTodoById(
        item.id,
        item.kind === "thread"
          ? "この会話を TODO から外しました"
          : "TODO から外しました",
      );
    } else {
      await addTodoItem(
        item,
        item.kind === "thread"
          ? "この会話を TODO に追加しました"
          : "TODO に追加しました",
      );
    }
  };

  // 「この1通だけ」TODO。長いスレッドの特定の1通を指したいとき用。
  const toggleMessageTodo = async (email: Email) => {
    if (todos.some((x) => x.id === email.id && x.kind !== "thread")) {
      await removeTodoById(email.id, "この1通を TODO から外しました");
    } else {
      await addTodoItem(
        makeTodoItem(email, "message"),
        "この1通を TODO に追加しました",
      );
    }
  };

  // 会議カード等から「期限付きで TODO に追加」。期限があるので受信箱バナー＋
  // （ONなら）OS通知のリマインド対象になる。既存TODOでも期限を上書きする。
  const addTodoWithDue = async (email: Email, dueIso: string) => {
    // 期限付きも既定は会話（スレッド）単位。既存TODOがあれば期限を上書き。
    const item = makeTodoItem(email, "thread", { due: dueIso });
    setTodos((list) =>
      list.some((x) => x.id === item.id)
        ? list.map((x) => (x.id === item.id ? { ...x, due: dueIso } : x))
        : [...list, item],
    );
    showToast("TODO に追加しました（期限付き）");
    try {
      await fetch("/api/todos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ item }),
      });
      await fetch("/api/todos", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: item.id, due: dueIso }),
      });
    } catch {
      /* optimistic */
    }
  };

  const setTodoDue = async (id: string, due: string | null) => {
    setTodos((list) =>
      list.map((x) => (x.id === id ? { ...x, due: due ?? undefined } : x)),
    );
    try {
      await fetch("/api/todos", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, due }),
      });
    } catch {
      /* optimistic */
    }
  };

  const setTodoNote = async (id: string, note: string) => {
    setTodos((list) =>
      list.map((x) => (x.id === id ? { ...x, note: note || undefined } : x)),
    );
    try {
      await fetch("/api/todos", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, note }),
      });
    } catch {
      /* optimistic */
    }
  };

  const setTodoDone = async (id: string, done: boolean) => {
    setTodos((list) =>
      list.map((x) =>
        x.id === id
          ? { ...x, done, doneAt: done ? new Date().toISOString() : undefined }
          : x,
      ),
    );
    try {
      await fetch("/api/todos", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, done }),
      });
    } catch {
      /* optimistic */
    }
  };

  const removeTodoItem = async (id: string) => {
    setTodos((list) => list.filter((x) => x.id !== id));
    try {
      await fetch(`/api/todos?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
    } catch {
      /* optimistic */
    }
  };

  // ── OpenProject 連携 ──────────────────────────────────────────────
  // 設定済みかを起動時に確認（送信ボタンの表示切替）。
  const loadOpStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/integrations/openproject");
      const d = (await res.json()) as { configured?: boolean };
      setOpEnabled(!!d.configured);
    } catch {
      /* 連携は任意機能 */
    }
  }, []);
  useEffect(() => {
    // async loader — setState only after the fetch resolves.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadOpStatus();
  }, [loadOpStatus]);

  // work package を起票する共通処理。成功でリンクを開き、todoId があれば紐付け。
  const sendToOpenProject = async (
    subject: string,
    description: string,
    todoId?: string,
    linkKey?: string,
  ): Promise<boolean> => {
    showToast(t("op.sending"));
    try {
      const res = await fetch("/api/integrations/openproject/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ subject, description, todoId, linkKey }),
      });
      const d = (await res.json()) as {
        ok: boolean;
        url?: string;
        error?: string;
      };
      if (d.ok && d.url) {
        showToast(t("op.sent"));
        if (todoId) loadTodos();
        // Shopify制約と同様 iframe 対策で navigate 相当は不要（外部URL）。デスクトップ/
        // ブラウザとも別タブで OpenProject を開く（外部URLなので target=_blank 可）。
        window.open(d.url, "_blank", "noopener,noreferrer");
        return true;
      }
      showToast(d.error ?? t("op.connect.fail"));
      return false;
    } catch {
      showToast(t("op.connect.fail"));
      return false;
    }
  };

  // メール本文から起票（reader）。差出人・受信日時・本文抜粋を description に。
  // ── Obsidian 連携 ─────────────────────────────────────────────────
  // 設定済み（vault パス実在）かを起動時に確認（本文の保存ボタン表示切替）。
  const loadObsidianStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/integrations/obsidian");
      const d = (await res.json()) as { configured?: boolean };
      setObsidianEnabled(!!d.configured);
    } catch {
      /* 連携は任意機能 */
    }
  }, []);
  useEffect(() => {
    // async loader — setState only after the fetch resolves.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadObsidianStatus();
  }, [loadObsidianStatus]);

  // 開いているメールを Obsidian vault に Markdown ノートとして保存（ローカル書き込みのみ）。
  const saveEmailToObsidian = async (email: Email) => {
    showToast(t("obsidian.saving"));
    try {
      const res = await fetch("/api/integrations/obsidian/add", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const d = (await res.json()) as { ok: boolean; error?: string };
      showToast(d.ok ? t("obsidian.saved") : (d.error ?? t("obsidian.fail")));
    } catch {
      showToast(t("obsidian.fail"));
    }
  };

  const sendEmailToOpenProject = async (email: Email) => {
    const excerpt = (email.body ?? email.snippet ?? "").slice(0, 2000);
    const desc = [
      `**${t("op.desc.from")}**: ${email.from.name ?? ""} <${email.from.email}>`,
      `**${t("op.desc.date")}**: ${email.date}`,
      "",
      excerpt,
      "",
      `_${t("op.desc.footer")}_`,
    ].join("\n");
    // スレッド優先でキーを付け、本文に状態チップが出るよう紐付ける。
    const linkKey = emailThreadTodoId(email) ?? email.id;
    const ok = await sendToOpenProject(
      email.subject || t("drafts.noSubject"),
      desc,
      undefined,
      linkKey,
    );
    // 起票直後に「このメールのタスク」チップを引き直す（即・双方向を体感）。
    if (ok) setOpLinkRefresh((n) => n + 1);
  };

  // TODO から起票。既に紐付け済みなら既存の work package を開くだけ。
  const sendTodoToOpenProject = async (todo: TodoItem) => {
    if (todo.opUrl) {
      window.open(todo.opUrl, "_blank", "noopener,noreferrer");
      return;
    }
    const desc = [
      `**${t("op.desc.from")}**: ${todo.fromName ?? ""} <${todo.fromEmail ?? ""}>`,
      todo.date ? `**${t("op.desc.date")}**: ${todo.date}` : "",
      "",
      `_${t("op.desc.footer")}_`,
    ]
      .filter(Boolean)
      .join("\n");
    await sendToOpenProject(
      todo.subject || t("drafts.noSubject"),
      desc,
      todo.id,
    );
  };

  // 読み取り専用 pull: 自分の未完了 work package を取得（オンデマンド）。
  const loadOpTasks = useCallback(async () => {
    if (!opEnabled) return;
    setOpTasksLoading(true);
    try {
      const res = await fetch("/api/integrations/openproject/pull");
      const d = (await res.json()) as { items?: OpWorkPackage[] };
      setOpTasks((d.items ?? []) as OpWorkPackage[]);
    } catch {
      /* 連携は任意機能 */
    } finally {
      setOpTasksLoading(false);
    }
  }, [opEnabled]);
  // プロジェクト進捗（読み取り専用・オンデマンド）。毎朝 TODO 画面で“今どこ”を見る。
  const loadOpProgress = useCallback(async () => {
    if (!opEnabled) return;
    setOpProgressLoading(true);
    try {
      const res = await fetch("/api/integrations/openproject/progress");
      const d = (await res.json()) as { progress?: OpProjectProgress | null };
      setOpProgress(d.progress ?? null);
    } catch {
      /* 連携は任意機能 */
    } finally {
      setOpProgressLoading(false);
    }
  }, [opEnabled]);
  // TODO画面を開いたとき（連携有効なら）自分のタスクと進捗を取り込む。
  useEffect(() => {
    if (view === "todo" && opEnabled) {
      // async loaders — setState only after the fetch resolves.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      loadOpTasks();
      // eslint-disable-next-line react-hooks/set-state-in-effect
      loadOpProgress();
    }
  }, [view, opEnabled, loadOpTasks, loadOpProgress]);

  // 開いているメールに紐づく WP の“今の状態”を取りに行く（本文チップ用）。
  // キーは TODO と同じ（スレッド優先、無ければメールID）。読み取り専用。
  const loadOpLink = useCallback(
    async (email: Email | null) => {
      const token = ++opLinkToken.current;
      if (!opEnabled || !email) {
        setOpLink(null);
        return;
      }
      const keys = [emailThreadTodoId(email), email.id].filter(
        (k): k is string => !!k,
      );
      try {
        const res = await fetch(
          `/api/integrations/openproject/links?keys=${encodeURIComponent(keys.join(","))}`,
        );
        const d = (await res.json()) as {
          links?: Record<string, OpWorkPackage>;
        };
        if (token !== opLinkToken.current) return; // superseded by a newer open
        // スレッドキー優先（会話に1つ）。無ければメールID。
        const hit = keys.map((k) => d.links?.[k]).find(Boolean) ?? null;
        setOpLink(hit);
      } catch {
        if (token === opLinkToken.current) setOpLink(null);
      }
    },
    [opEnabled],
  );
  // 選択メールが変わるたび／起票直後に引き直す（opEnabled の切替時も）。
  useEffect(() => {
    // async loader — setState only after the fetch resolves.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadOpLink(selected);
  }, [selected, loadOpLink, opLinkRefresh]);

  // ── devlog 連携（MCP経由）──────────────────────────────────────────
  const loadDevlogStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/integrations/devlog");
      const d = (await res.json()) as { configured?: boolean };
      setDevlogEnabled(!!d.configured);
    } catch {
      /* 連携は任意機能 */
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadDevlogStatus();
  }, [loadDevlogStatus]);

  const sendToDevlog = async (
    title: string,
    description: string,
    todoId?: string,
  ): Promise<boolean> => {
    showToast(t("dv.sending"));
    try {
      const res = await fetch("/api/integrations/devlog/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title, description, todoId }),
      });
      const d = (await res.json()) as {
        ok: boolean;
        url?: string;
        error?: string;
      };
      if (d.ok && d.url) {
        showToast(t("dv.sent"));
        if (todoId) loadTodos();
        window.open(d.url, "_blank", "noopener,noreferrer");
        return true;
      }
      showToast(d.error ?? t("dv.connect.fail"));
      return false;
    } catch {
      showToast(t("dv.connect.fail"));
      return false;
    }
  };

  const sendEmailToDevlog = async (email: Email) => {
    const excerpt = (email.body ?? email.snippet ?? "").slice(0, 2000);
    const desc = [
      `**${t("op.desc.from")}**: ${email.from.name ?? ""} <${email.from.email}>`,
      `**${t("op.desc.date")}**: ${email.date}`,
      "",
      excerpt,
      "",
      `_${t("op.desc.footer")}_`,
    ].join("\n");
    await sendToDevlog(email.subject || t("drafts.noSubject"), desc);
  };

  const sendTodoToDevlog = async (todo: TodoItem) => {
    if (todo.devlogUrl) {
      window.open(todo.devlogUrl, "_blank", "noopener,noreferrer");
      return;
    }
    const desc = [
      `**${t("op.desc.from")}**: ${todo.fromName ?? ""} <${todo.fromEmail ?? ""}>`,
      todo.date ? `**${t("op.desc.date")}**: ${todo.date}` : "",
      "",
      `_${t("op.desc.footer")}_`,
    ]
      .filter(Boolean)
      .join("\n");
    await sendToDevlog(todo.subject || t("drafts.noSubject"), desc, todo.id);
  };

  const loadDevlogTasks = useCallback(async () => {
    if (!devlogEnabled) return;
    setDevlogTasksLoading(true);
    try {
      const res = await fetch("/api/integrations/devlog/pull");
      const d = (await res.json()) as { items?: DevlogIssue[] };
      setDevlogTasks((d.items ?? []) as DevlogIssue[]);
    } catch {
      /* 連携は任意機能 */
    } finally {
      setDevlogTasksLoading(false);
    }
  }, [devlogEnabled]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (view === "todo" && devlogEnabled) loadDevlogTasks();
  }, [view, devlogEnabled, loadDevlogTasks]);

  // ── Nextcloud 連携（CalDAV）─────────────────────────────────────────
  const loadNextcloudStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/integrations/nextcloud");
      const d = (await res.json()) as { configured?: boolean };
      setNextcloudEnabled(!!d.configured);
    } catch {
      /* 連携は任意機能 */
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadNextcloudStatus();
  }, [loadNextcloudStatus]);

  const loadGcalStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/calendar/status");
      const d = (await res.json()) as { configured?: boolean };
      setGcalEnabled(!!d.configured);
    } catch {
      /* 連携は任意機能 */
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadGcalStatus();
  }, [loadGcalStatus]);

  // カレンダー登録の共通本体。endpoint と済みトーストだけ差し替える。
  const calendarDescOf = (todo: TodoItem) =>
    [
      `${t("op.desc.from")}: ${todo.fromName ?? todo.fromEmail ?? ""}`,
      `_${t("op.desc.footer")}_`,
    ]
      .filter(Boolean)
      .join("\n");

  // TODO の期限を Nextcloud カレンダーに登録（済みなら UID 再利用＝上書き）。
  const addTodoToNextcloud = async (todo: TodoItem) => {
    if (!todo.due) return void showToast(t("nc.needDue"));
    showToast(t("nc.adding"));
    try {
      const res = await fetch("/api/integrations/nextcloud/add", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: todo.subject || t("drafts.noSubject"),
          description: calendarDescOf(todo),
          start: todo.due,
          todoId: todo.id,
          uid: todo.ncEventUid,
        }),
      });
      const d = (await res.json()) as { ok: boolean; error?: string };
      if (d.ok) {
        showToast(t("nc.added"));
        loadTodos();
      } else showToast(d.error ?? t("nc.connect.fail"));
    } catch {
      showToast(t("nc.connect.fail"));
    }
  };

  // TODO の期限を Google カレンダーに登録（既存 Gmail OAuth 再利用・iCalUIDで上書き）。
  const addTodoToGoogleCalendar = async (todo: TodoItem) => {
    if (!todo.due) return void showToast(t("nc.needDue"));
    showToast(t("gc.adding"));
    try {
      const res = await fetch("/api/calendar/add-todo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: todo.subject || t("drafts.noSubject"),
          description: calendarDescOf(todo),
          start: todo.due,
          todoId: todo.id,
        }),
      });
      const d = (await res.json()) as { ok: boolean; error?: string };
      if (d.ok) {
        showToast(t("gc.added"));
        loadTodos();
      } else showToast(d.error ?? t("gc.fail"));
    } catch {
      showToast(t("gc.fail"));
    }
  };

  // カレンダー連携の宛先（設定済みのものだけ）。TodoView は 1件なら直接、複数なら小メニュー。
  const calendarTargets = [
    nextcloudEnabled && {
      id: "nextcloud" as const,
      label: t("nc.title"),
      onAdd: addTodoToNextcloud,
      isAdded: (todo: TodoItem) => !!todo.ncEventUid,
    },
    gcalEnabled && {
      id: "google" as const,
      label: t("gc.title"),
      onAdd: addTodoToGoogleCalendar,
      isAdded: (todo: TodoItem) => !!todo.gcalEventId,
    },
  ].filter(Boolean) as {
    id: "nextcloud" | "google";
    label: string;
    onAdd: (todo: TodoItem) => void;
    isAdded: (todo: TodoItem) => boolean;
  }[];

  // 起票（work package / issue 作成）連携の宛先（設定済みのものだけ）。カレンダーと同じ
  // 「1件=直接／複数=小メニュー」作法を、メール本文（EmailReader）と TODO（TodoView）両方で使う。
  const emailIssueTargets = [
    opEnabled && {
      id: "openproject" as const,
      label: t("op.sendMail"),
      icon: FolderKanban,
      onSend: sendEmailToOpenProject,
    },
    devlogEnabled && {
      id: "devlog" as const,
      label: t("dv.sendMail"),
      icon: ScrollText,
      onSend: sendEmailToDevlog,
    },
  ].filter(Boolean) as {
    id: "openproject" | "devlog";
    label: string;
    icon: LucideIcon;
    onSend: (email: Email) => void;
  }[];
  const todoIssueTargets = [
    opEnabled && {
      id: "openproject" as const,
      label: t("op.sendTodo"),
      icon: FolderKanban,
      onSend: sendTodoToOpenProject,
      isLinked: (todo: TodoItem) => !!todo.opUrl,
    },
    devlogEnabled && {
      id: "devlog" as const,
      label: t("dv.sendTodo"),
      icon: ScrollText,
      onSend: sendTodoToDevlog,
      isLinked: (todo: TodoItem) => !!todo.devlogUrl,
    },
  ].filter(Boolean) as {
    id: "openproject" | "devlog";
    label: string;
    icon: LucideIcon;
    onSend: (todo: TodoItem) => void;
    isLinked: (todo: TodoItem) => boolean;
  }[];

  // Live-ish clock for「期限切れ」判定（renderでDate.now禁止のReact19対応）。
  const [nowMs, setNowMs] = useState(0);
  useEffect(() => {
    const tick = () => setNowMs(Date.now());
    tick();
    const timer = setInterval(tick, 60_000);
    return () => clearInterval(timer);
  }, []);

  const openTodoCount = todos.filter((x) => !x.done).length;
  const overdueTodoCount = nowMs
    ? todos.filter((x) => !x.done && x.due && new Date(x.due).getTime() < nowMs)
        .length
    : 0;
  // 期限を過ぎた TODO を OS 通知で1回だけ知らせる（設定ONのときのみ）。既に通知した
  // IDは localStorage で覚え、再読込でも重複通知しない。アプリ内バナーは従来どおり。
  useEffect(() => {
    if (!nowMs) return;
    const due = todos.filter(
      (x) => !x.done && x.due && new Date(x.due).getTime() < nowMs,
    );
    if (due.length === 0) return;
    let notified: Set<string>;
    try {
      notified = new Set(
        JSON.parse(localStorage.getItem("asanagi:notified-todos") ?? "[]"),
      );
    } catch {
      notified = new Set();
    }
    const fresh = due.filter((x) => !notified.has(x.id));
    if (fresh.length === 0) return;
    for (const x of fresh) {
      fireNotification(
        "期限の TODO があります",
        x.subject || x.fromName || "メール",
      );
      notified.add(x.id);
    }
    try {
      localStorage.setItem(
        "asanagi:notified-todos",
        JSON.stringify([...notified].slice(-500)),
      );
    } catch {
      /* ignore */
    }
  }, [nowMs, todos]);

  // 新着メールの OS 通知（設定ONのときだけ）。受信箱の最新日時(watermark)を基準に、
  // それより新しい未読が増えたら通知。初回は watermark を置くだけで鳴らさない＝
  // 既存メールやフォルダ移動では鳴らない。アプリを開いている間のポーリング(再取得)で
  // 発火する。重複回避は watermark の前進で担保（端末ごとの状態なので localStorage）。
  useEffect(() => {
    if (folder !== "inbox" || emails.length === 0 || !getMailNotify()) return;
    const WM = "asanagi:mail-watermark";
    let watermark = 0;
    try {
      watermark = Number(localStorage.getItem(WM) ?? 0) || 0;
    } catch {
      /* ignore */
    }
    const times = emails
      .map((e) => +new Date(e.date))
      .filter((n) => !Number.isNaN(n));
    const newest = times.length ? Math.max(...times) : 0;
    if (!newest) return;
    const save = () => {
      try {
        localStorage.setItem(WM, String(newest));
      } catch {
        /* ignore */
      }
    };
    if (!watermark) {
      save(); // 初回シード: 通知しない
      return;
    }
    const fresh = emails.filter((e) => +new Date(e.date) > watermark && !e.read);
    save(); // 各新着は一度だけ評価（前進させて重複通知を防ぐ）
    if (fresh.length === 0) return;
    const notifyMany = (list: Email[], manyLabel: string) => {
      if (list.length === 1)
        notify(list[0].from.name || list[0].from.email, list[0].subject || "");
      else if (list.length > 1) notify(manyLabel);
    };
    if (!getImportantOnly()) {
      notifyMany(fresh, `新着メール ${fresh.length}件`);
      return;
    }
    // D(a): 重要だけ通知 — Jev(なければLLM/ヒューリスティック)で分類し high のみ通知。
    // 連打を避け先頭数件に限定。判定結果は emails にも書き戻す（開封時の再分類を防ぎ、
    // 一覧の重要度バッジにも反映）。best-effort（失敗は黙殺）。
    void (async () => {
      const targets = fresh.slice(0, 8);
      const high: Email[] = [];
      const patches = new Map<string, Partial<Email>>();
      for (const m of targets) {
        try {
          const res = await fetch("/api/ai/classify", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email: m, locale }),
          });
          const data = await res.json();
          patches.set(m.id, {
            importance: data.importance as Importance,
            importanceReason: data.reason,
            threat: (data.threat as Email["threat"]) ?? undefined,
          });
          if (data?.importance === "high") high.push(m);
        } catch {
          /* best-effort */
        }
      }
      if (patches.size) {
        setEmails((list) =>
          list.map((e) =>
            patches.has(e.id) ? { ...e, ...patches.get(e.id) } : e,
          ),
        );
      }
      notifyMany(high, `重要な新着メール ${high.length}件`);
    })();
  }, [emails, folder, locale]);

  // スレッドTODO / メールTODO を別集合に分け、会話単位でも「済み」を判定する。
  const { threadTodoKeys, messageTodoIds } = splitTodoKeys(todos);
  const isSelectedTodo = selected
    ? isEmailOnTodo(selected, threadTodoKeys, messageTodoIds)
    : false;
  // この1通だけのTODOが付いているか（本文の「この1通だけ」トグル状態用）。
  const isSelectedMessageTodo = selected
    ? messageTodoIds.has(selected.id)
    : false;
  // この会話（スレッド）がTODOか（メニューの「会話」側チェック表示用）。
  const selectedThreadKey = selected ? emailThreadTodoId(selected) : null;
  const isSelectedThreadTodo = selectedThreadKey
    ? threadTodoKeys.has(selectedThreadKey)
    : false;

  // Newest request wins: a slow live response must never overwrite a fresher
  // folder/account the user has since switched to.
  const listReq = useRef(0);
  const listInFlight = useRef<{ key: string; ctrl: AbortController } | null>(null);
  // Which view `emails` currently holds, and the last list of the other views, so
  // a list we already have is never hidden behind the skeleton.
  const shownList = useRef<string | null>(null);
  const keptLists = useRef(new Map<string, Email[]>());
  const loadList = useCallback(
    async (
      f: FolderView,
      acct: string,
      opts?: { silent?: boolean; joinInFlight?: boolean },
    ) => {
      // "vip" / "starred" are filtered VIEWS over the inbox — fetch the inbox and
      // narrow it client-side (vip = sender labeled 重要取引先). "starred" keeps its
      // own server path (\Flagged). Everything else maps 1:1 to a server folder.
      const reqState: FolderView = f === "vip" ? "inbox" : f;
      const listKey = `${reqState}|${acct}`;
      // 同じ一覧を取得中なら相乗りする（遅い回線でウィンドウを行き来するたびに
      // 取得をやり直すと、いつまでも終わらない）。
      if (opts?.joinInFlight && listInFlight.current?.key === listKey) return;
      const token = ++listReq.current;
      // 追い越した取得は中断する。放置すると最大30秒ブラウザの接続枠を占有し、
      // ローカルキャッシュの読み出しまで順番待ちになる。
      listInFlight.current?.ctrl.abort();
      const ctrl = new AbortController();
      listInFlight.current = { key: listKey, ctrl };

      // 骨組み表示は「この一覧をまだ一度も持っていない」ときだけ。手元にあれば
      // ネットワークに関係なく即座に出し、更新は裏で行う。
      if (shownList.current !== listKey) {
        if (shownList.current)
          keptLists.current.set(shownList.current, emailsRef.current);
        const kept = keptLists.current.get(listKey);
        shownList.current = kept ? listKey : null;
        if (kept) setEmails(kept);
        setLoading(!kept);
      }
      // silent＝一覧を「待たせずに」裏で最新化する更新（タブから戻った／ウィンドウ
      // 再フォーカス等）。リフレッシュ表示を出さない。一覧はタブ非依存の共有ビュー
      // なので、ユーザーを待たせずに常に最新であるべき（ユーザー指摘 2026-12-16）。
      if (!opts?.silent) setRefreshing(true);
      const apply = (data: { emails?: Email[]; accounts?: AccountInfo[] }) => {
        if (token !== listReq.current) return; // superseded
        const list: Email[] = data.emails ?? [];
        setEmails(list);
        shownList.current = listKey;
        setLoading(false);
        if (data.accounts) setAccounts(data.accounts);
        setCounts((c) => ({
          ...c,
          // "vip" is an inbox filter (unread count is derived in render from the
          // labels), so don't overwrite it from the unfiltered inbox list here.
          ...(f === "vip" ? {} : { [f]: list.filter((e) => !e.read || f !== "inbox").length }),
        }));
      };
      const base = `/api/emails?state=${reqState}&account=${encodeURIComponent(acct)}`;
      // Parse defensively: a broken/empty response (e.g. dev server mid-rebuild)
      // must never throw a runtime error or wipe the visible list.
      const readJson = async (res: Response) =>
        res.ok ? await res.json().catch(() => null) : null;
      try {
        // 1) Paint instantly from the local cache (no provider round-trip).
        try {
          const cdata = await readJson(
            await fetchWithTimeout(
              `${base}&cached=1`,
              { signal: ctrl.signal },
              CACHE_FETCH_TIMEOUT_MS,
            ),
          );
          if (token !== listReq.current) return;
          if (cdata && (cdata.emails ?? []).length) {
            apply(cdata); // content is on screen; revalidate quietly
          }
        } catch {
          /* cache is best-effort; fall through to live */
        }
        if (token !== listReq.current) return; // superseded while waiting
        // 2) Revalidate live and replace when it lands. Bounded by a timeout so a
        //    slow/unreachable IMAP server ends the spinner (→ keep the cached list)
        //    instead of turning forever (ユーザー要望: タイムアウトで必ず終わらせる)。
        const data = await readJson(
          await fetchWithTimeout(
            base,
            { signal: ctrl.signal },
            LIST_FETCH_TIMEOUT_MS,
          ),
        );
        if (token !== listReq.current) return;
        if (data) {
          reportNet(true, "list"); // ライブ取得成功＝接続は生きている（右上ピル）
          apply(data);
          if (data.stale?.length) {
            setToast(
              `オフライン表示: ${data.stale.join(", ")} はキャッシュから表示中`,
            );
            setTimeout(() => setToast(null), 4000);
          }
        }
      } catch {
        /* network/parse failure → keep what's shown; the next load retries */
        if (token === listReq.current) reportNet(false, "list");
      } finally {
        // 表示の後始末は「最後に走った取得」が必ず行う（silent でも）。以前は
        // silent が通常の更新を追い越すと誰も解除せず、骨組みのまま固まっていた。
        if (token === listReq.current) {
          listInFlight.current = null;
          // Nothing could be loaded: don't show another folder's mail here.
          if (shownList.current !== listKey) setEmails([]);
          setLoading(false);
          setRefreshing(false); // live revalidation done
        }
        loadStorage(); // cache just changed → refresh the meter
      }
    },
    [loadStorage],
  );

  useEffect(() => {
    // Fetch the mailbox when the folder or account view changes (data sync).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadList(folder, account);
  }, [folder, account, loadList]);

  // 一覧に戻ってきたら新着を取りに行く。一覧はタブの背後で常にマウントされているが、
  // 自動取得は上の [folder, account] 変更時だけだったため、タブで作業している間に
  // 届いたメールが反映されず「別タブを開き直すまで古いまま」になっていた（ユーザー
  // 指摘 2026-12-15）。全タブを閉じて一覧が前面に出た瞬間(activeId→null)に再検証。
  // タブ間の切替(activeId: A→B)や、フォルダ変更(上の効果が担当)では走らせない。
  const wasListFront = useRef(activeId === null);
  useEffect(() => {
    const listFront = activeId === null && view === "mail" && !showSettings && !showSweep;
    if (listFront && !wasListFront.current) {
      loadList(folderRef.current, accountRef.current, { silent: true });
    }
    wasListFront.current = listFront;
  }, [activeId, view, showSettings, showSweep, loadList]);

  // ウィンドウ/タブに戻ってきたときも新着を取りに行く（別アプリから戻った・配布アプリを
  // 再フォーカスした、等）。メール画面を見ている間だけ（設定/一凪オーバーレイ中は除く）。
  useEffect(() => {
    const revalidate = () => {
      if (document.visibilityState !== "visible") return;
      if (view !== "mail" || showSettings || showSweep) return;
      loadList(folderRef.current, accountRef.current, {
        silent: true,
        joinInFlight: true,
      });
    };
    window.addEventListener("focus", revalidate);
    document.addEventListener("visibilitychange", revalidate);
    return () => {
      window.removeEventListener("focus", revalidate);
      document.removeEventListener("visibilitychange", revalidate);
    };
  }, [view, showSettings, showSweep, loadList]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async count fetch
    loadDraftsCount();
  }, [loadDraftsCount]);

  useEffect(() => {
    // Refresh on mount and whenever the open mail changes (so closing a mail
    // where a note was just edited updates the list badge).
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async fetch
    loadNoteIds();
  }, [loadNoteIds, selectedId]);

  useEffect(() => {
    // Load contact labels + rules on mount and whenever we return to the mail
    // view (so labels/rules edited elsewhere show up on the list). eslint-disable
    // justified: these only kick off async fetches that set state in a callback.
    if (view !== "mail") return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async fetch
    loadContactMeta();
    loadRules();
  }, [loadContactMeta, loadRules, view]);

  useEffect(() => {
    // TODO は常に読み込む（サイドバー件数・受信箱の期限切れバナー用）。ビュー切替の
    // たびに最新化して、TODOビューでの変更が他画面にも反映されるようにする。
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async fetch
    loadTodos();
  }, [loadTodos, view]);

  // 朝の一掃: 受信箱が読み込まれた直後に1日の最初だけポップアップ。
  // 判断済みを除いた「未さばき」が5通以上あるときだけ開く（空ポップアップや
  // 永遠の再表示を防ぐ）。
  useEffect(() => {
    if (sweepPrompted.current || showSweep) return;
    if (
      view !== "mail" ||
      folder !== "inbox" ||
      composerActive ||
      searchResults !== null
    )
      return;
    if (emails.length < 5) return;
    // 手元の一覧が先に出るので、最新の取得が終わるまで待つ（今朝届いた分を数え
    // 損ねたり、古い一覧のまま開いたりしないように）。
    if (loading || refreshing) return;
    // 自動表示モード（設定: 表示しない / 朝だけ / 常に）。同期読み取りで非ブロッキング。
    // off・時間外なら自動では出さない（手動ボタンからはいつでも開ける）。
    if (!sweepAutoAllowed(getSweepAutoMode())) return;
    const last = Number(localStorage.getItem("asanagi:last-sweep") ?? 0);
    if (Date.now() - last < 12 * 3600_000) return;
    sweepPrompted.current = true;
    (async () => {
      try {
        const res = await fetch("/api/sweep/reviewed");
        const reviewed = new Set<string>((await res.json()).ids ?? []);
        // 朝の一凪と同じ時間窓の新着だけを「未さばき」として数える。
        const pending = emails.filter(
          (e) => !reviewed.has(e.id) && inSweepWindow(e),
        ).length;
        if (pending >= 5) setShowSweep(true);
      } catch {
        setShowSweep(true); // 取得失敗時は従来どおり開く
      }
    })();
  }, [
    emails,
    view,
    folder,
    composerActive,
    searchResults,
    showSweep,
    loading,
    refreshing,
  ]);

  // On-demand full-history search (#40): cache results come instantly via
  // the debounce below; this widens to the providers' server search.
  const [serverSearched, setServerSearched] = useState(false);
  const [serverSearching, setServerSearching] = useState(false);

  // ブラウザの「戻る」で、開いている重なり（作成画面・モーダル・選択中の
  // メール）を1枚ずつ閉じる。Next.js は SPA で履歴が1件しか積まれないため、
  // 重なりが開いたら History API で1件積み、popstate で最前面を閉じる。
  // （URLは変えない＝ルーティング不要）
  const backArmed = useRef(false);
  // Folder navigation history (戻る returns to the previously-viewed folder).
  const folderStack = useRef<FolderView[]>([]);
  // True while we consume our own pushed entry via history.back() — keeps the
  // popstate handler from also reverting a folder for our self-fired event.
  const suppressPop = useRef(false);
  useEffect(() => {
    const open = activeId !== null || showSettings || showSweep;
    if (open && !backArmed.current) {
      backArmed.current = true;
      history.pushState({ asanagiOverlay: true }, "");
    } else if (!open && backArmed.current) {
      // UI操作で全部閉じた → 積んだ履歴を1件消費して綺麗にする。
      backArmed.current = false;
      suppressPop.current = true;
      history.back();
    }
  }, [activeId, showSettings, showSweep]);

  useEffect(() => {
    const onPop = () => {
      // Ignore the popstate we triggered ourselves to clean up an overlay entry.
      if (suppressPop.current) {
        suppressPop.current = false;
        return;
      }
      backArmed.current = false;
      // 最前面のレイヤーを1枚だけ閉じる（残りは上のeffectが再度積み直す）。
      if (showSweep) setShowSweep(false);
      else if (showSettings) setShowSettings(false);
      else if (activeId !== null) {
        // タブが開いている → 戻るで直前のタブへ。無ければ一覧に戻す（開いている
        // タブはストリップに残るので、進む＝タブをクリックで戻れる）。
        if (!tabsGoBack()) clearActive();
      } else if (folderStack.current.length > 0) {
        // No overlay open → 戻るで前のフォルダへ。
        const prev = folderStack.current.pop()!;
        setView("mail");
        setFolder(prev);
        setSearchQuery("");
        setSearchResults(null);
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [activeId, tabsGoBack, clearActive, showSweep, showSettings]);

  // Debounced cache search; clearing the box returns to the folder view.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- query changed = new search session
    setServerSearched(false);
    if (!searchQuery.trim()) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setSearchResults(null);
      return;
    }
    const t = setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/search?q=${encodeURIComponent(searchQuery)}`,
        );
        if (!res.ok) throw new Error(`search ${res.status}`);
        const data = await res.json();
        setSearchError(false);
        setSearchResults(data.emails ?? []);
      } catch {
        // Distinguish failure from "no hits": an error must not read as 0件.
        setSearchError(true);
        setSearchResults([]);
      }
    }, 300);
    return () => clearTimeout(t);
  }, [searchQuery]);

  // Navigating folders/views no longer destroys a draft: a composer lives in
  // its own tab and stays in the strip while you browse. Closing a compose tab
  // is the only discard, and that prompts in handleCloseTab.
  const closeComposeTab = (id: string) => {
    const tb = tabs.find((t) => t.id === id);
    if (
      tb?.kind === "compose" &&
      !window.confirm("作成中のメールを破棄しますか？（まだ送信されていません）")
    )
      return false;
    closeTab(id);
    return true;
  };

  // タブの一括クローズ（「すべて閉じる」）。作成中(未送信)の作成タブが含まれる
  // ときだけ、まとめて1回の破棄確認を出す（1枚ごとに聞かない）。閲覧タブだけなら
  // 確認不要でそのまま閉じる。
  const closeAllTabsWithConfirm = () => {
    const n = composeTabs.length;
    if (
      n > 0 &&
      !window.confirm(
        `作成中のメールが${n}件あります。すべて破棄してタブを閉じますか？（まだ送信されていません）`,
      )
    )
      return;
    closeAllTabs();
  };

  const changeFolder = (f: FolderView) => {
    // Clicking a folder returns to the list; any open tab (reader/compose) stays
    // in the strip, one click away. Only a plain list→list switch records folder
    // history (戻る returns to the previous folder) — tab history covers the rest.
    const hadOverlay = activeId !== null || showSettings || showSweep;
    if (!hadOverlay && view === "mail" && f !== folder) {
      folderStack.current.push(folder);
      history.pushState({ asanagiFolder: true }, "");
    }
    if (activeId !== null) clearActive();
    setView("mail");
    setFolder(f);
    // Folder clicks must visibly switch even while showing search results.
    setSearchQuery("");
    setSearchResults(null);
    setSelectedId(null);
    setSelected(null);
    setThread(null);
    setChecked(new Set());
  };

  // Sidebar: pick an account AND folder together (folders nested per account).
  // Both state updates are batched → the [folder, account] effect loads once.
  const changeAccountFolder = (key: string, f: FolderView) => {
    if (activeId !== null) clearActive();
    setView("mail");
    setAccount(key);
    setFolder(f);
    setSearchQuery("");
    setSearchResults(null);
    setSelectedId(null);
    setSelected(null);
    setThread(null);
    setChecked(new Set());
  };

  // Poll the scheduler (also flushes any due sends server-side).
  useEffect(() => {
    const tick = async () => {
      try {
        const res = await fetch("/api/schedule");
        const data = await res.json();
        const items = (data.items ?? []) as { status: string }[];
        setScheduledCount(
          items.filter((s) => s.status === "scheduled").length,
        );
        // 予約送信の失敗はユーザーが見ていない間に起きる＝最も事故りやすい。
        // 未送信として必ず表に出す。
        setFailedScheduledCount(items.filter((s) => s.status === "failed").length);
        if (data.flushed > 0 && folder !== "inbox") loadList(folder, account);
      } catch {
        /* ignore */
      }
    };
    tick();
    const id = setInterval(tick, 20_000);
    return () => clearInterval(id);
  }, [folder, account, loadList]);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 2600);
  };

  // App-wide toast bus: deep children (e.g. AttachmentList) emit
  // `asanagi:toast` instead of prop-drilling a callback through the reader.
  useEffect(() => {
    const onToast = (e: Event) => {
      const msg = (e as CustomEvent<string>).detail;
      if (typeof msg !== "string") return;
      setToast(msg);
      setTimeout(() => setToast(null), 2600);
    };
    window.addEventListener("asanagi:toast", onToast);
    return () => window.removeEventListener("asanagi:toast", onToast);
  }, []);

  // Desktop (Tauri): external links (`target="_blank"` / other-origin http(s))
  // do nothing in the WebView, so intercept their clicks app-wide and open them
  // in the OS browser. Internal (same-origin) links fall through to the router.
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0) return;
      const a = (e.target as HTMLElement | null)?.closest?.("a[href]") as
        | HTMLAnchorElement
        | null;
      if (!a) return;
      if (!/^https?:\/\//i.test(a.href)) return; // only http(s)
      if (a.hostname === window.location.hostname) return; // internal
      e.preventDefault();
      const href = a.href;
      void import("@tauri-apps/api/core")
        .then(({ invoke }) => invoke("open_external", { url: href }))
        .catch((err) => {
          // 従来は握り潰していた。原因をログに残し、window.open へフォールバック。
          console.error("[asanagi] open_external failed; falling back", err);
          try {
            window.open(href, "_blank", "noopener,noreferrer");
          } catch {
            /* nothing more we can do */
          }
        });
    };
    // Capture phase: plain-text autolinks (LinkedText) call stopPropagation() on
    // their own onClick to avoid triggering the row/card click, which would stop
    // a bubble-phase listener here from ever firing (→ those links did nothing).
    // Capturing runs before the anchor's handler, so we route the click first.
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);

  // Widen the current search to the providers' full history (#40).
  // Manual memoization is intentional (deps are the value inputs; setState setters
  // are stable), so opt out of the React Compiler's preserve-memoization check.
  // eslint-disable-next-line react-hooks/preserve-manual-memoization
  const searchServer = useCallback(async () => {
    const q = searchQuery.trim();
    if (!q || serverSearching) return;
    setServerSearching(true);
    try {
      const res = await fetch(
        `/api/search?q=${encodeURIComponent(q)}&scope=server`,
      );
      const data = await res.json();
      setSearchResults(data.emails ?? []);
      setServerSearched(true);
      if (data.stale?.length) {
        setToast(`接続できないアカウントがあります: ${data.stale.join(", ")}`);
        setTimeout(() => setToast(null), 2600);
      }
    } catch {
      setToast("サーバ検索に失敗しました");
      setTimeout(() => setToast(null), 2600);
    } finally {
      setServerSearching(false);
    }
  }, [searchQuery, serverSearching]);

  // AI検索: 現在のヒット群から「経緯」をAIがまとめる（クリック時だけ＝勝手に課金しない）。
  const runSearchDigest = useCallback(async () => {
    const q = searchQuery.trim();
    const msgs = searchResults;
    if (!q || !msgs?.length) return;
    setSearchDigest("loading");
    try {
      const res = await fetch("/api/ai/search-digest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: q, messages: msgs, locale }),
      });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      setSearchDigest(data.digest ?? "error");
    } catch {
      setSearchDigest("error");
    }
  }, [searchQuery, searchResults, locale]);

  // 検索語が変われば経緯はやり直し（古い経緯を残さない）。
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSearchDigest(null);
  }, [searchQuery]);

  // Surface the result of the Gmail OAuth round-trip (?gmail= / ?gmail_error=).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const ok = params.get("gmail");
    const err = params.get("gmail_error");
    if (!ok && !err) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setToast(
      ok === "connected"
        ? "Gmail を接続しました"
        : `Gmail 接続に失敗しました（${err}）`,
    );
    setTimeout(() => setToast(null), 4000);
    window.history.replaceState(null, "", window.location.pathname);
  }, []);

  // Desktop (Tauri) mailto handler. The native side (src-tauri/src/lib.rs) receives
  // an OS `mailto:` open and injects the URL via win.eval — both as a CustomEvent
  // ("asanagi:mailto") and as a window global set before this listener mounts
  // (cold start, i.e. the app was launched BY the mailto click). Either path opens
  // a prefilled compose tab. Harmless in the browser (nothing injects these).
  useEffect(() => {
    const handle = (url: unknown) => {
      if (typeof url !== "string") return;
      const init = composeInitFromMailto(url);
      if (init) startComposeRef.current(init);
    };
    const w = window as unknown as { __ASANAGI_PENDING_MAILTO__?: string };
    if (typeof w.__ASANAGI_PENDING_MAILTO__ === "string") {
      const pending = w.__ASANAGI_PENDING_MAILTO__;
      w.__ASANAGI_PENDING_MAILTO__ = undefined;
      handle(pending);
    }
    const onEvt = (e: Event) => handle((e as CustomEvent).detail);
    window.addEventListener("asanagi:mailto", onEvt);
    return () => window.removeEventListener("asanagi:mailto", onEvt);
  }, []);

  // One slot each: opening the next mail lets go of the previous mail's requests.
  const openSlot = useRef<AbortController | null>(null);
  const threadSlot = useRef<AbortController | null>(null);
  const classifySlot = useRef<AbortController | null>(null);

  const classify = useCallback(
    async (email: Email) => {
      if (email.importance) return;
      const token = ++classifyToken.current;
      setClassifying(true);
      try {
        const res = await fetchWithTimeout(
          "/api/ai/classify",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email, locale }),
            signal: takeOver(classifySlot),
          },
          CLASSIFY_TIMEOUT_MS,
        );
        const data = await res.json();
        if (token !== classifyToken.current) return; // a newer selection won
        const patch = {
          importance: data.importance as Importance,
          importanceReason: data.reason,
          threat: (data.threat as Email["threat"]) ?? undefined,
        };
        setSelected((s) => (s && s.id === email.id ? { ...s, ...patch } : s));
        setEmails((list) =>
          list.map((e) => (e.id === email.id ? { ...e, ...patch } : e)),
        );
      } catch {
        /* AI unreachable / superseded → leave the mail unclassified */
      } finally {
        if (token === classifyToken.current) setClassifying(false);
      }
    },
    [locale],
  );

  // Load the conversation for the opened email. Cache-first (instant, ~20ms)
  // then revalidate live in the background — the live provider.thread() can take
  // ~8s for a big Gmail thread (and IMAP get ~15s), which used to block the
  // whole conversation (rail + cards) from appearing. stale-while-revalidate.
  const loadThread = useCallback(async (email: Email) => {
    const token = ++threadToken.current;
    if (!email.account || !email.threadId) {
      setThread(null);
      loadedThreadKey.current = null;
      return;
    }
    const keyStr = `${email.account}/${email.threadId}`;
    // 同じ会話内の別メッセージへ切替えたときは、会話を null に落とさない
    // （ThreadView を unmount させず、開いたメッセージへ即アンカーさせる＝
    // 「タブを押したのに検索結果の最新が出る」競合を断つ）。別スレッドに移った
    // ときだけ一旦クリアして取り直す。
    if (loadedThreadKey.current !== keyStr) {
      setThread(null);
      loadedThreadKey.current = keyStr;
    }
    const key = encodeURIComponent(keyStr);
    // 1) Cache-first paint — the conversation shows immediately.
    let cacheMsgs: Email[] = [];
    try {
      const cdata = await fetch(`/api/threads/${key}?cached=1`).then((r) =>
        r.json(),
      );
      if (cdata.messages?.length) cacheMsgs = cdata.messages as Email[];
      if (token === threadToken.current && cacheMsgs.length) {
        setThread(cacheMsgs);
      }
    } catch {
      /* cache is best-effort — fall through to live */
    }
    // 2) Revalidate live (server-side threading / freshest state), then MERGE
    //    with the cache — don't REPLACE. The live IMAP thread() matches by a
    //    single References root, so a shattered conversation (members under a
    //    different root) or an archived member the server search misses would
    //    VANISH if we replaced. Union keeps every message we already have while
    //    the live copy refreshes state/read where they overlap. (実害: 受信箱に
    //    残っている重要メールが会話ビューから消える。)
    if (token !== threadToken.current) return; // another mail was opened
    try {
      const res = await fetchWithTimeout(
        `/api/threads/${key}`,
        { signal: takeOver(threadSlot) },
        OPEN_FETCH_TIMEOUT_MS,
      );
      const data = await res.json();
      if (token === threadToken.current && data.messages)
        setThread(mergeThreadMessages(cacheMsgs, data.messages as Email[]));
    } catch {
      /* thread view is progressive enhancement */
    }
  }, []);

  // List-side inline expansion: fetch a thread's members from the local cache
  // (instant, cross-folder — your own sent replies included). Best-effort; an
  // empty result just means the row won't expand.
  const loadThreadMembers = useCallback(
    async (email: Email): Promise<Email[]> => {
      if (!email.account || !email.threadId) return [];
      try {
        const res = await fetch(
          `/api/threads/${encodeURIComponent(`${email.account}/${email.threadId}`)}?cached=1`,
        );
        const data = await res.json();
        return (data.messages as Email[]) ?? [];
      } catch {
        return [];
      }
    },
    [],
  );

  // Paint the reader pane for an email. Independent of tabs: `openEmail` owns
  // the tab, this owns the fetch. Re-running on tab re-focus is cheap (cache
  // paints in ~20ms, classify no-ops once classified) so it's safe to call on
  // every reader-tab activation.
  const selectEmail = useCallback(
    async (id: string) => {
      setSelectedId(id);
      setReaderLoading(true); // 取得開始（supersede 時は後続 call が再度 true にする）
      // 同じ会話内の別メッセージへ切替えたときは、取得を待たずロード済みの会話から
      // 即座に本文を差し替える（キャッシュ往復の数百ms〜数秒、前のメール＝検索結果が
      // 出たままになる「タブを押しても検索結果が上にくる」事象を断つ）。full fetch は
      // このあと走り、より新しい状態・HTML で置き換える。
      const inThread = threadRef.current?.find((m) => m.id === id);
      if (inThread) setSelected(inThread);
      // 開いた＝その会話を読んだ。一覧行の太字は「会話にどれか未読があれば太字」
      // (threadList の unread=members.some(!read)) で決まるため、開いた1通だけでなく
      // 一覧にある同じ会話(threadId)のメッセージをまとめて既読にする。でないと
      // 複数通スレッドは残りの未読で太字が消えない。
      const cur = emailsRef.current ?? [];
      const tid = cur.find((e) => e.id === id)?.threadId;
      const alsoRead = cur
        .filter(
          (e) => !e.read && e.id !== id && !!tid && e.threadId === tid,
        )
        .map((e) => e.id);
      setEmails((list) =>
        list.map((e) =>
          e.id === id || (!!tid && e.threadId === tid)
            ? { ...e, read: true }
            : e,
        ),
      );
      // サーバにも反映（開いた1通は下の GET が既読化するので、同スレッドの残りだけ
      // PATCH。best-effort＝失敗しても一覧の楽観更新は維持）。
      // 1本ずつ送る: 未読の多い会話で一斉に送ると接続枠を使い切り、本文も待たされる。
      void (async () => {
        for (const rid of alsoRead) {
          await fetch(`/api/emails/${encodeURIComponent(rid)}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ read: true }),
          }).catch(() => {});
        }
      })();

      const token = ++selectToken.current;
      const enc = encodeURIComponent(id);
      let painted = false;

      // 1) Cache-first paint — instant, no provider round-trip (offline-safe).
      try {
        const cdata = await fetchWithTimeout(
          `/api/emails/${enc}?cached=1`,
          {},
          CACHE_FETCH_TIMEOUT_MS,
        ).then((r) => r.json());
        if (token === selectToken.current && cdata?.email) {
          setSelected(cdata.email);
          loadThread(cdata.email);
          painted = true;
        }
      } catch {
        /* cache is best-effort — fall through to live */
      }

      // 2) Revalidate live (fresh state / html / read-sync) and replace on land.
      //    The route itself falls back to cache on network error, so offline
      //    still resolves to the cached copy rather than throwing.
      let data: { email?: Email; error?: string; needsReauth?: boolean } = {};
      try {
        // Bounded so a slow/unreachable server ends the spinner (→ keep the cache
        // paint + attachment terminal state) instead of turning forever.
        data = await fetchWithTimeout(
          `/api/emails/${enc}`,
          // Superseded already → still send it (it marks the mail read), but
          // without taking the slot from the mail that is open now.
          token === selectToken.current ? { signal: takeOver(openSlot) } : {},
          OPEN_FETCH_TIMEOUT_MS,
        ).then((r) => r.json());
      } catch {
        /* offline / network error / timeout → keep whatever the cache painted */
        if (token === selectToken.current) reportNet(false, "open"); // 右上の接続ピルへ
      }
      if (token !== selectToken.current) return; // superseded by another open

      if (data.email) {
        reportNet(true, "open"); // ライブ取得成功＝接続は生きている
        setSelected(data.email);
        renameReader(id, tabTitleForEmail(data.email));
        classify(data.email);
        loadThread(data.email);
        // 一覧を追従: 開いたメールが今の一覧に無く（例: スレッドの「このメールを
        // 開く」でアーカイブ済みを開いた）別フォルダに属するなら、左の一覧を
        // そのフォルダへ切り替える（選択はそのまま＝行が現れてハイライト＋
        // 自動スクロール）。検索中はクロスフォルダ表示なので触らない。
        // Only follow the list to the mail's folder on an EXPLICIT open (user
        // clicked it) — not when the reader-sync effect re-selects a fallback
        // tab after a close (archive/trash), which would jump the list to that
        // tab's folder (e.g. 送信箱) unexpectedly.
        const explicit = explicitOpenRef.current === id;
        explicitOpenRef.current = null; // one-shot: consume the explicit-open flag
        if (
          explicit &&
          searchResults === null &&
          data.email.state !== folder &&
          !emailsRef.current.some((e) => e.id === id)
        ) {
          setFolder(data.email.state);
          loadList(data.email.state, account);
        }
      } else if (!painted) {
        // 何も表示できていない時だけエラー扱い（キャッシュが出ていれば維持）。
        setSelectedId(null);
        showToast(data.error ?? "メールを開けませんでした");
        if (data.needsReauth) setShowSettings(true); // 再認証へ誘導
      }
      setReaderLoading(false); // 取得完了（supersede 時は上の早期 return で触らない）
    },
    [
      classify,
      loadThread,
      renameReader,
      searchResults,
      folder,
      loadList,
      account,
    ],
  );

  // Open an email as a reader tab (focus it if already open), then paint it.
  // The sync effect below drives selectEmail when the active tab is a reader —
  // covering both this path and re-focusing an existing tab from the strip.
  const openEmail = useCallback(
    (id: string) => {
      if (!makeRoomIfSingle()) return;
      setView("mail");
      explicitOpenRef.current = id; // user open → allow folder-follow in selectEmail
      const e = emailsRef.current.find((x) => x.id === id);
      openReader(id, e ? tabTitleForEmail(e) : "メール");
    },
    [openReader, makeRoomIfSingle],
  );

  // Active tab → reader pane. A reader tab paints its email; deactivation
  // empties the pane. A compose tab leaves the (hidden) reader state untouched.
  useEffect(() => {
    if (activeTab?.kind === "reader") {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- focus a reader tab → paint it
      if (selectedId !== activeTab.emailId) void selectEmail(activeTab.emailId);
    } else if (activeId === null) {
      setSelectedId(null);
      setSelected(null);
      setThread(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- key off the active tab only
  }, [activeId]);

  // Thread-unit by default: a conversation row carries every member id, so
  // archiving a row clears the whole conversation (docs/04 §1.4).
  const mutateState = useCallback(
    async (
      ids: string[],
      state: MailboxState,
      label: string,
      opts?: { learn?: boolean },
    ) => {
      const set = new Set(ids);
      setEmails((list) => list.filter((e) => !set.has(e.id)));
      // 検索結果はフォルダ横断で表示したまま（受信箱のように除去しない）ので、
      // 代わりに state を更新する＝現在地バッジが変わり「操作が効いた」と分かる
      // （検索中にアーカイブしても何も起きないように見える問題の修正）。
      setSearchResults((prev) =>
        prev
          ? prev.map((e) => (set.has(e.id) ? { ...e, state } : e))
          : prev,
      );
      // 消したメールを選択状態からも外す（行ホバーのアーカイブ等で選択に
      // ゴミが残り、一括操作が破綻するのを防ぐ）。
      setChecked((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        for (const id of ids) next.delete(id);
        return next.size === prev.size ? prev : next;
      });
      if (selectedId && set.has(selectedId)) {
        // The open mail was archived/trashed → drop its reader tab and pane,
        // and return to the list (受信箱) instead of falling back to whatever
        // tab was open before (e.g. a 送信済み mail that would jump the list).
        closeTab(`r:${selectedId}`, { toList: true });
        setSelectedId(null);
        setSelected(null);
        setThread(null);
      }
      // 即時フィードバック（一覧は上で除去済み）。サーバ反映は待たず背後で行い、
      // 90通でもUIが固まらない。失敗時だけ通知して実状態に取り直す。
      // サーバ書き込みの完了 promise を返す（呼び出し側が await すれば反映後に
      // リロードできる。await しない archive/trash 単発は従来どおり即時）。
      showToast(ids.length > 1 ? `${label}（${ids.length}通）` : label);
      // 学習: 受信箱で直接さばいた処分も教師信号にする（朝の一凪ダイアログ以外
      // の操作が今まで学習に反映されていなかった）。ゴミ箱=「低＋ゴミ箱行き」、
      // アーカイブ=「アーカイブ行き」（重要度は変えない＝対応済みの重要メールを
      // 誤って低にしない）。並行PATCHの競合を避けるため1リクエストにまとめる。
      // ただし opts.learn===false の呼び出し（送信後の「送信してアーカイブ」等）は
      // 学習させない: 返信は「この相手は重要」の証であって「この相手をアーカイブ
      // せよ」の指示ではない。返信のたびにアーカイブ学習すると、よく返信する最重要の
      // 相手ほど自動アーカイブ対象になる本末転倒が起きる（実害・ユーザー指摘2026-12-15）。
      if ((opts?.learn ?? true) && (state === "archived" || state === "trashed")) {
        const senders = [
          ...new Set(
            ids
              .map(
                (id) => emailsRef.current.find((e) => e.id === id)?.from.email,
              )
              .filter((v): v is string => Boolean(v)),
          ),
        ];
        if (senders.length) {
          void fetch("/api/sweep/learn", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              signals: senders.map((fromEmail) =>
                state === "trashed"
                  ? { fromEmail, importance: "low", action: "trash" }
                  : { fromEmail, action: "archive" },
              ),
            }),
          }).catch(() => {});
        }
      }
      return (async () => {
        // 1リクエストでまとめて反映（サーバ側で account ごとに Gmail batchModify /
        // IMAP 一括 move）。メールごとに PATCH を N 本投げる旧設計を廃止。
        const res = await fetch("/api/emails/state", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ids, state }),
        }).catch(() => null);
        if (res && res.ok) return;
        const reauth = res?.status === 401;
        showToast(
          reauth
            ? "Gmailの認証が切れています（接続設定から再認証してください）"
            : `${ids.length > 1 ? `${ids.length}通` : "メール"}を移動できませんでした（サーバ反映に失敗）`,
        );
        if (reauth) setShowSettings(true);
        loadList(folder, account); // 楽観的除去を取り消し、実状態に同期
      })();
    },
    [selectedId, folder, account, loadList, closeTab],
  );

  const archive = (ids: string[]) =>
    mutateState(ids, "archived", "アーカイブしました");

  /** 朝の一掃の実行: 推奨ごとにまとめて移動し、スヌーズ時刻を記録。 */
  const applySweep = async (archiveIds: string[], trashIds: string[]) => {
    // mutateState は楽観更新（一覧から即除去）を同期で行い、サーバ反映の settle
    // promise を返す。ここで settle を await してしまうと、100通超の Gmail 反映が
    // 終わるまでダイアログが閉じず「確定」が数秒回り続ける（＝すぐ消えない）。
    // UI 上は既に消えているので settle は待たず、背後で反映→完了後に受信箱を同期。
    // 失敗時は mutateState 側がトースト＋再取得でフォローする（best-effort）。
    const settles: Promise<unknown>[] = [];
    if (archiveIds.length)
      settles.push(mutateState(archiveIds, "archived", "一凪: アーカイブ"));
    if (trashIds.length)
      settles.push(mutateState(trashIds, "trashed", "一凪: ゴミ箱へ"));
    localStorage.setItem("asanagi:last-sweep", String(Date.now()));
    if (settles.length) {
      // サーバ反映の完了後に受信箱を再取得（新着取り込み＋実状態に同期）。
      void Promise.all(settles).then(() => loadList(folder, account));
    }
  };
  const trash = (ids: string[]) =>
    mutateState(ids, "trashed", "ゴミ箱に移動しました");
  const restore = (ids: string[]) =>
    mutateState(ids, "inbox", "受信箱に戻しました");

  // 迷惑メール報告: 差出人/ドメインを危険として学習し、ゴミ箱へ移動する。
  const reportSpam = async (email: Email) => {
    try {
      await fetch(`/api/emails/${encodeURIComponent(email.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reportSpam: { fromEmail: email.from.email } }),
      });
    } catch {
      /* learning is best-effort */
    }
    await mutateState(
      [email.id],
      "junk",
      "迷惑メールとして報告し、迷惑メールフォルダへ移動しました",
    );
  };

  // 「問題無し」: 誤検知を打ち消し、安全な差出人として学習。警告フラグを外す。
  const markSafe = async (email: Email) => {
    // Clear the flag for every mail from this sender (learned safe), so the list
    // is consistent immediately — not just the open one.
    const from = email.from.email.toLowerCase();
    setSelected((s) =>
      s && s.from.email.toLowerCase() === from
        ? { ...s, threat: undefined }
        : s,
    );
    setEmails((list) =>
      list.map((e) =>
        e.from.email.toLowerCase() === from ? { ...e, threat: undefined } : e,
      ),
    );
    try {
      await fetch(`/api/emails/${encodeURIComponent(email.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ markSafe: { fromEmail: email.from.email } }),
      });
      showToast("問題無しとして学習しました（今後は警告しません）");
    } catch {
      /* learning is best-effort; the flag is already cleared locally */
    }
  };

  const toggleGrouping = () =>
    setGrouping((v) => {
      const next = !v;
      try {
        localStorage.setItem(GROUPING_PREF_KEY, next ? "on" : "off");
      } catch {
        /* private mode etc. — preference just won't stick */
      }
      return next;
    });

  const changeGroupAxis = (axis: GroupAxis) => {
    setGroupAxis(axis);
    try {
      localStorage.setItem(GROUP_AXIS_KEY, axis);
    } catch {
      /* private mode etc. — preference just won't stick */
    }
  };

  // 検索結果はグルーピングしない（1ヒット=1行）。まとめると代表＝最新メール（＝自分の
  // 返信になりがち）が前面に出て、クリックしたいヒット本体が裏に隠れてしまうため。
  // 通常フォルダはトグルどおり会話グルーピング。検索は本文（引用含む）を対象にする
  // ため、同じスレッドの返信が軒並みヒットして同じ会話が何件も並ぶ。検索結果は常に
  // スレッドで束ねて1会話=1行にし、重複を解消する（クリックでそのスレッドを開く）。
  // 重要な人ビュー: 受信箱メールを「差出人が重要取引先(VIP)」に絞る（ローカルの
  // 連絡先ラベルで判定。サーバ概念は増やさない）。会話グルーピング前に絞るので、
  // 残るのはVIP差出人のメールだけ＝「重要な人からのメール」一覧になる。
  const viewEmails =
    folder === "vip"
      ? emails.filter((e) => contactLabel(e.from.email) === "vip")
      : emails;
  const rows = buildRows(
    searchResults ?? viewEmails,
    searchResults !== null ? true : grouping,
  );

  // 連動: 開いているメールの会話ID。一覧は「その会話の行」を点灯＆スクロール追従する
  // （EmailList 側で row.email.threadId と突き合わせ）。開いた1通の id が一覧行の積載
  // メンバーに無く（別フォルダのコピー等）ても会話単位で当てられるようにする。読み込んだ
  // 会話(thread)の中の当該メール、無ければ現在の一覧から引く。
  const selectedThreadId = useMemo(() => {
    if (!selectedId) return null;
    const inThread = thread?.find((m) => m.id === selectedId)?.threadId;
    if (inThread) return inThread;
    return emails.find((e) => e.id === selectedId)?.threadId ?? null;
  }, [selectedId, thread, emails]);

  // 重要な人バッジ: 受信箱メールが読み込まれている時だけ正確に出せる（他フォルダ表示
  // 中は emails が別フォルダなので出さない）。未読のVIPメール数。
  const vipUnread = useMemo(() => {
    if (folder !== "inbox" && folder !== "vip") return undefined;
    return emails.filter((e) => !e.read && contactLabel(e.from.email) === "vip")
      .length;
  }, [emails, folder, contactLabel]);
  const displayCounts = useMemo(
    () => (vipUnread == null ? counts : { ...counts, vip: vipUnread }),
    [counts, vipUnread],
  );

  // Bulk selection: rows are checked by representative id; an action expands
  // each checked row to its full conversation (ThreadRow.ids).
  const toggleChecked = useCallback((repId: string) => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(repId)) next.delete(repId);
      else next.add(repId);
      return next;
    });
  }, []);

  // Shift+click range: add every row between the anchor and the clicked row
  // (連続選択)。EmailList が表示順の id 配列を渡してくる。
  const selectRange = useCallback((ids: string[]) => {
    setChecked((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
  }, []);

  const bulkAct = async (state: MailboxState, label: string) => {
    const ids = rows
      .filter((r) => checked.has(r.email.id))
      .flatMap((r) => r.ids);
    if (!ids.length) return;
    setChecked(new Set());
    await mutateState(ids, state, label);
  };

  // Bulk 迷惑メール報告: report every checked conversation as spam/phishing.
  // Learns once per distinct sender (教師データ) then trashes all of them.
  const bulkReportSpam = async () => {
    const targetRows = rows.filter((r) => checked.has(r.email.id));
    if (!targetRows.length) return;
    const ids = targetRows.flatMap((r) => r.ids);
    // One learning report per distinct sender (representative email id).
    const bySender = new Map<string, Email>();
    for (const r of targetRows) {
      if (!bySender.has(r.email.from.email))
        bySender.set(r.email.from.email, r.email);
    }
    setChecked(new Set());
    await Promise.all(
      Array.from(bySender.values()).map((e) =>
        fetch(`/api/emails/${encodeURIComponent(e.id)}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reportSpam: { fromEmail: e.from.email } }),
        }).catch(() => {}),
      ),
    );
    await mutateState(
      ids,
      "junk",
      `${targetRows.length}件を迷惑メールとして報告しました`,
    );
  };

  // Mark a set of mails' importance — a per-sender training signal (教師データ)
  // for each, so the AI's future judgments improve. Shared by the conversation
  // bulk bar and the per-message (thread sub-row) selection.
  const importanceForEmails = async (
    targets: Email[],
    importance: Importance,
  ) => {
    if (!targets.length) return;
    setEmails((list) =>
      list.map((e) =>
        targets.some((t) => t.id === e.id) ? { ...e, importance } : e,
      ),
    );
    await Promise.all(
      targets.map((e) =>
        fetch(`/api/emails/${encodeURIComponent(e.id)}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            importanceFeedback: { importance, fromEmail: e.from.email },
          }),
        }).catch(() => {}),
      ),
    );
    const label =
      importance === "high" ? "重要" : importance === "low" ? "低" : "通常";
    showToast(`${targets.length}件を「${label}」として学習しました`);
  };

  // Bulk importance for the checked conversation rows (acts on each 代表=差出人).
  const bulkImportance = async (importance: Importance) => {
    const targets = rows
      .filter((r) => checked.has(r.email.id))
      .map((r) => r.email);
    if (!targets.length) return;
    setChecked(new Set());
    await importanceForEmails(targets, importance);
  };

  /** Star toggle — optimistic UI, server-synced (Gmail STARRED / IMAP \Flagged). */
  const toggleStar = useCallback(
    async (id: string) => {
      const target =
        emails.find((e) => e.id === id) ??
        (selected?.id === id ? selected : null);
      const next = !target?.starred;
      setEmails((list) =>
        // In the starred view, unstarring removes the row right away.
        folder === "starred" && !next
          ? list.filter((e) => e.id !== id)
          : list.map((e) => (e.id === id ? { ...e, starred: next } : e)),
      );
      setSelected((s) => (s && s.id === id ? { ...s, starred: next } : s));
      try {
        const res = await fetch(`/api/emails/${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ starred: next }),
        });
        if (!res.ok) throw new Error();
        showToast(next ? "スターを付けました" : "スターを外しました");
      } catch {
        // Roll back the optimistic update on failure.
        setEmails((list) =>
          list.map((e) => (e.id === id ? { ...e, starred: !next } : e)),
        );
        setSelected((s) => (s && s.id === id ? { ...s, starred: !next } : s));
        showToast("スターの更新に失敗しました");
      }
    },
    [emails, selected, folder],
  );

  /** Mark an (already-read) mail back to unread — optimistic, server-synced. */
  const markUnread = useCallback(async (id: string) => {
    setEmails((list) =>
      list.map((e) => (e.id === id ? { ...e, read: false } : e)),
    );
    setSelected((s) => (s && s.id === id ? { ...s, read: false } : s));
    try {
      const res = await fetch(`/api/emails/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ read: false }),
      });
      if (!res.ok) throw new Error();
      showToast("未読に戻しました");
    } catch {
      setEmails((list) =>
        list.map((e) => (e.id === id ? { ...e, read: true } : e)),
      );
      setSelected((s) => (s && s.id === id ? { ...s, read: true } : s));
      showToast("未読への変更に失敗しました");
    }
  }, []);

  const onImportanceFeedback = async (importance: Importance) => {
    if (!selected) return;
    setSelected({
      ...selected,
      importance,
      importanceReason: "あなたが指定した重要度です。",
    });
    setEmails((list) =>
      list.map((e) => (e.id === selected.id ? { ...e, importance } : e)),
    );
    await fetch(`/api/emails/${encodeURIComponent(selected.id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        importanceFeedback: { importance, fromEmail: selected.from.email },
      }),
    });
    showToast("学習しました（今後の判定に反映されます）");
  };

  /** Open the composer with a prepared initial state. `target` overrides the
   *  reply source — so a per-message 返信 in the thread replies to THAT message
   *  (In-Reply-To = its Message-ID), not just whatever is anchored. */
  const openCompose = useCallback(
    async (kind: ComposeKind, mode: ComposeAI, target?: Email) => {
      const src = target ?? selected;
      if (kind !== "new" && !src) return;
      // Each compose opens its own tab — several drafts can live at once, so
      // starting a new one never replaces an in-progress one (no prompt).
      const selfAddresses = accounts
        .map((a) => a.address)
        .filter((s): s is string => !!s);
      // 宛名整形: プレーン返信/全返信は、相手の連絡先メタ（会社名・敬称）を引いて
      // 「会社名 / 担当者様」の宛名にする。AIモードは本文をAIが書くので対象外。
      let recipientMeta: RecipientMeta | undefined;
      if (mode === "plain" && (kind === "reply" || kind === "replyAll")) {
        const gt = greetTargetOf(kind, src ?? undefined, selfAddresses);
        if (gt?.email) {
          try {
            const r = await fetch(
              `/api/contacts/meta?email=${encodeURIComponent(gt.email)}`,
            );
            const d = (await r.json()) as {
              resolved?: { company?: string; honorific?: string };
            };
            const m = d.resolved;
            if (m && (m.company || m.honorific)) {
              recipientMeta = { company: m.company, honorific: m.honorific };
            }
          } catch {
            /* fall back to the default「様」salutation */
          }
        }
      }
      const init = buildCompose(
        kind,
        mode,
        src ?? undefined,
        selfAddresses,
        recipientMeta,
      );
      // New mail from a specific account view sends from that account.
      if (kind === "new" && account !== "all") init.account = account;
      // Conversation so far → AI drafting context (agreed dates, open points).
      if (kind !== "new" && thread && thread.length > 1) init.history = thread;
      startCompose(init);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- startCompose stable
    [selected, accounts, account, thread],
  );

  /** Reply/forward to a specific thread message (per-message action buttons). */
  const replyToMessage = useCallback(
    (id: string, kind: ComposeKind, mode: ComposeAI) => {
      const m =
        thread?.find((x) => x.id === id) ??
        (selected?.id === id ? selected : undefined);
      openCompose(kind, mode, m ?? undefined);
    },
    [thread, selected, openCompose],
  );

  const onSent = (
    kind: "sent" | "scheduled",
    tab: Extract<WorkTab, { kind: "compose" }>,
  ) => {
    const init = tab.init;
    const wasReply = init.kind === "reply" || init.kind === "replyAll";
    const fromDraft = init.draftId != null;
    const src = init.source;
    closeTab(tab.id);
    // 返信＝「この相手は重要」の暗黙シグナル。アーカイブするか否かに関わらず、
    // 返信した相手の重要度を high として学習する（sender 単位・domain には一般化
    // しない）。これが「返信した相手ほど目立つ」挙動の土台（ユーザー方針 2026-12-15）。
    if (wasReply && src?.from?.email) {
      void fetch(`/api/emails/${encodeURIComponent(src.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          repliedImportant: { fromEmail: src.from.email },
        }),
      }).catch(() => {});
    }
    // 「送信してアーカイブ」は撤去（ユーザー方針 2026-12-16:「メール送信後に
    // アーカイブする」は不要）。返信しても相手は受信トレイに残す。片付けたい時は
    // 手動でアーカイブする。重要な相手は上の repliedImportant で「重要」学習される。
    showToast(kind === "sent" ? "送信しました" : "予約しました");
    // 送信した返信を、今見ている画面にすぐ反映する（送信後に反映されず「送信箱には
    // あるのに会話/一覧に出ない」の解消）。/api/send は送信済みコピーを同期的に
    // ローカルキャッシュへ upsert してから返すので、ここで取り直せば cache-first で
    // 即座に出る（楽観追加より堅実＝重複・順序崩れが無い）。即時送信のみ対象（予約は
    // まだ送信されていないので会話末尾に出さない）。
    if (kind === "sent") {
      // (a) 開いている会話なら取り直して送信メールを末尾に出す。
      if (
        wasReply &&
        src?.account &&
        src?.threadId &&
        loadedThreadKey.current === `${src.account}/${src.threadId}`
      ) {
        void loadThread(src);
      }
      // (b) 一覧も裏で静かに再取得＝戻った時に返信済みマーク・会話順が反映される。
      void loadList(folderRef.current, accountRef.current, { silent: true });
    }
    if (fromDraft) loadDraftsCount(); // sent draft was deleted server-side
  };

  // Draft saved from the composer → close its tab, confirm, refresh the badge.
  const onSavedDraft = (tabId: string) => {
    closeTab(tabId);
    showToast("下書きを保存しました");
    loadDraftsCount();
  };

  // Resume editing a saved draft in the composer.
  const openDraft = (d: SavedDraft) => {
    setView("mail"); // 下書きビューから再開 → 作成タブ（mail）へ戻す
    startCompose({
      kind: "new",
      mode: "plain",
      to: d.to ?? [],
      cc: d.cc ?? [],
      bcc: d.bcc ?? [],
      subject: d.subject,
      body: d.body,
      account: d.account,
      inReplyTo: d.inReplyTo,
      threadId: d.threadId,
      draftId: d.id,
      attachments: d.attachments,
      htmlSend: d.htmlSend,
    });
  };

  // Keyboard shortcuts.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Never hijack OS/browser shortcuts (Cmd+C copy, Cmd+R reload, …).
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || replying) return;
      // Don't steal "c" etc. while the user has text selected for copying.
      if (!window.getSelection()?.isCollapsed) return;
      if (e.key === "c") {
        // Compose new — works even with an empty list.
        e.preventDefault();
        openCompose("new", "plain");
        return;
      }
      if (view !== "mail" || !rows.length) return;
      // Navigation and bulk actions operate on conversation rows.
      const idx = rows.findIndex((r) => r.email.id === selectedId);
      const rowIds = idx >= 0 ? rows[idx].ids : selectedId ? [selectedId] : [];
      if (e.key === "j") {
        e.preventDefault();
        openEmail(
          rows[Math.min(rows.length - 1, idx + 1)]?.email.id ??
            rows[0].email.id,
        );
      } else if (e.key === "k") {
        e.preventDefault();
        openEmail(rows[Math.max(0, idx - 1)]?.email.id ?? rows[0].email.id);
      } else if (e.key === "s" && selectedId) {
        e.preventDefault();
        toggleStar(selectedId);
      } else if (e.key === "x" && selectedId) {
        // Gmail-style: toggle the focused row in/out of the bulk selection.
        e.preventDefault();
        const row = rows.find((r) => r.email.id === selectedId);
        if (row) toggleChecked(row.email.id);
      } else if (
        e.key === "e" &&
        rowIds.length &&
        folder !== "archived" &&
        folder !== "sent"
      ) {
        archive(rowIds);
      } else if (
        (e.key === "#" || e.key === "Backspace") &&
        rowIds.length &&
        folder !== "trashed"
      ) {
        trash(rowIds);
      } else if (e.key === "r" && selected) {
        e.preventDefault();
        openCompose("reply", "ai");
      } else if (e.key === "R" && selected) {
        e.preventDefault();
        openCompose("reply", "plain");
      } else if (e.key === "a" && selected) {
        e.preventDefault();
        openCompose("replyAll", "plain");
      } else if (e.key === "f" && selected) {
        e.preventDefault();
        openCompose("forward", "plain");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, selectedId, selected, folder, replying, view, openCompose, openEmail]);

  // Defined once, placed differently per layout: classic = 一覧(左)｜本文(右)、
  // geek = 一覧(上)｜本文(下)。EmailList adapts via horizontal/width/height.
  // 下書きの紐付け: 会話(threadId)単位で「この会話に下書きあり」を判定。
  const draftThreadIds = new Set(
    drafts.map((d) => d.threadId).filter((x): x is string => Boolean(x)),
  );
  const matchingDraft = selected?.threadId
    ? drafts.find((d) => d.threadId === selected.threadId)
    : undefined;

  const emailListEl = (
    <EmailList
      folder={folder}
      rows={rows}
      loading={loading && searchResults === null}
      refreshing={refreshing && searchResults === null}
      selectedId={selectedId}
      selectedThreadId={selectedThreadId}
      searchQuery={searchQuery}
      searching={searchResults !== null}
      searchError={searchError}
      searchMode={searchMode}
      onSetSearchMode={setSearchMode}
      searchDigest={searchDigest}
      onRunSearchDigest={runSearchDigest}
      searchCorpus={searchResults ?? []}
      grouping={grouping}
      groupAxis={groupAxis}
      noteIds={noteIds}
      contactLabel={contactLabel}
      contactColor={contactColor}
      ruleColor={ruleColor}
      overdueTodoCount={overdueTodoCount}
      onOpenTodos={() => setView("todo")}
      draftThreadIds={draftThreadIds}
      onChangeGroupAxis={changeGroupAxis}
      accountLabels={
        accounts.length > 1 && (account === "all" || searchResults !== null)
          ? Object.fromEntries(
              accounts.map((a) => [a.key, a.address ?? a.label]),
            )
          : null
      }
      serverSearched={serverSearched}
      serverSearching={serverSearching}
      checkedIds={checked}
      onToggleCheck={toggleChecked}
      onSelectRange={selectRange}
      onCheckAll={() => setChecked(new Set(rows.map((r) => r.email.id)))}
      onClearChecked={() => setChecked(new Set())}
      onBulkArchive={() => bulkAct("archived", "一括アーカイブしました")}
      onBulkRestore={() => bulkAct("inbox", "受信箱に戻しました")}
      onBulkTrash={() => bulkAct("trashed", "一括でゴミ箱に移動しました")}
      onBulkReportSpam={bulkReportSpam}
      onBulkImportance={bulkImportance}
      onImportanceFor={importanceForEmails}
      onServerSearch={searchServer}
      onSearchChange={setSearchQuery}
      onToggleGrouping={toggleGrouping}
      onSelect={openEmail}
      onLoadThreadMembers={loadThreadMembers}
      onArchive={archive}
      onRestore={restore}
      onTrash={trash}
      onToggleStar={toggleStar}
      threadTodoKeys={threadTodoKeys}
      messageTodoIds={messageTodoIds}
      onToggleTodo={toggleTodo}
      onRefresh={() => loadList(folder, account)}
      agedDraftCount={agedDraftCount}
      onOpenDrafts={() => {
        if (activeId !== null) clearActive();
        setView("drafts");
      }}
      width={listWidth}
      horizontal={layout === "geek"}
      height={listHeight}
    />
  );
  const readerEl = (
    <EmailReader
      email={selected}
      loading={readerLoading}
      thread={thread}
      folder={folder}
      classifying={classifying}
      onArchive={() => selected && archive([selected.id])}
      onTrash={() => selected && trash([selected.id])}
      onRestore={() => selected && restore([selected.id])}
      onReply={openCompose}
      onReplyMessage={replyToMessage}
      onToggleStar={() => selected && toggleStar(selected.id)}
      onMarkUnread={() => selected && markUnread(selected.id)}
      senderLabel={
        selected
          ? contactLabel(
              selected.state === "sent" && selected.to[0]
                ? selected.to[0].email
                : selected.from.email,
            )
          : undefined
      }
      onImportanceFeedback={onImportanceFeedback}
      onReportSpam={() => selected && reportSpam(selected)}
      onMarkSafe={() => selected && markSafe(selected)}
      onCreateRule={() => selected && createRuleFromEmail(selected)}
      isTodo={isSelectedTodo}
      onToggleTodo={() => selected && toggleTodo(selected)}
      // 「この1通だけ」: スレッドがある時だけ意味を持つ副選択肢。
      isThreadTodo={isSelectedThreadTodo}
      isMessageTodo={isSelectedMessageTodo}
      onToggleMessageTodo={
        selected?.threadId
          ? () => selected && toggleMessageTodo(selected)
          : undefined
      }
      issueTargets={emailIssueTargets}
      onSaveToObsidian={obsidianEnabled ? saveEmailToObsidian : undefined}
      openProjectLink={opLink}
      onNoteSaved={loadNoteIds}
      highlight={searchResults !== null ? searchQuery : undefined}
      onOpenMessage={openEmail}
      draft={matchingDraft}
      onResumeDraft={openDraft}
      horizontal={layout === "geek"}
      hasNote={selected ? noteIds.has(selected.id) : false}
      onAddTodoDue={
        selected ? (due) => addTodoWithDue(selected, due) : undefined
      }
      onReloadAttachments={
        selected ? () => selectEmail(selected.id) : undefined
      }
    />
  );

  return (
    <div className="flex h-full">
      <Sidebar
        folder={folder}
        view={view}
        counts={displayCounts}
        scheduledCount={scheduledCount}
        draftsCount={draftsCount}
        failedDraftsCount={failedDraftsCount}
        failedScheduledCount={failedScheduledCount}
        todosCount={openTodoCount}
        overdueTodosCount={overdueTodoCount}
        emailConfigured={emailConfigured}
        accounts={accounts}
        account={account}
        storage={storage}
        onSelect={changeFolder}
        onSelectView={(v) => {
          // Views live alongside the tabs; switching away keeps every tab (and
          // its draft) mounted in the strip, reachable when you return to mail.
          if (activeId !== null) clearActive();
          setView(v);
        }}
        onSelectAccountFolder={changeAccountFolder}
        onOpenSettings={() => setShowSettings(true)}
        onOpenScheduled={() => {
          if (activeId !== null) clearActive();
          setView("scheduled");
        }}
        onOpenDrafts={() => {
          if (activeId !== null) clearActive();
          setView("drafts");
        }}
        onOpenSweep={() => setShowSweep(true)}
        onCompose={() => openCompose("new", "plain")}
        layout={layout}
        onSetLayout={setLayoutMode}
        tabsEnabled={tabsEnabled}
        onSetTabsEnabled={setTabsMode}
      />
      {/* Work column: the tab strip sits atop the list/reader/composer area.
          Composer visibility is gated by view==="mail", so views no longer need
          a composer guard. min-h-0 keeps the column inside the viewport so its
          scrollable children (list/reader) scroll internally, not the page. */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {/* 常時表示: いまどの AI に繋がっているか。返信前に必ず目に入るよう最上部へ
          （クラウド/オンプレの別・到達性をヘルスドットで示す）。 */}
      <div className="flex h-9 shrink-0 items-center justify-end gap-2 border-b border-border px-3">
        {/* いまネットワーク（メールサーバ）に届いているか。送信Timeoutが多い件の
            可視化: 送信/一覧/本文取得の実結果とオフライン検知で色が変わる（飾りの
            ドットではなく実通信の結果で動く）。クリックで直近エラーと「再確認」。 */}
        <ConnectionStatusChip
          onRecheck={() =>
            loadList(folderRef.current, accountRef.current)
          }
        />
        <AiStatusChip variant="bar" onOpenSettings={() => setShowSettings(true)} />
        {/* モデル表示の隣に設定への直行口（左下の歯車と同じ接続設定を開く）。
            チップは詳細パネル経由だが、ここは1クリックで設定へ＝「右上にも設定を」要望。 */}
        <button
          onClick={() => setShowSettings(true)}
          title={t("settings.aiConnected")}
          aria-label={t("settings.aiConnected")}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-fg-subtle transition-colors hover:bg-surface hover:text-fg"
        >
          <Settings className="size-4" />
        </button>
      </div>
      {view === "mail" && tabsEnabled && tabs.length > 0 && (
        <WorkTabStrip
          tabs={tabs}
          activeId={activeId}
          onActivate={activateTab}
          onClose={closeComposeTab}
          onCloseAll={closeAllTabsWithConfirm}
          onBack={tabsGoBack}
          onForward={tabsGoForward}
          canBack={tabsCanBack}
          canForward={tabsCanForward}
        />
      )}
      {view === "contacts" && (
        // 受信箱と同じく flex-1 + overflow-hidden の行で高さを確定させる。これが
        // 無いと ContactsView 内のリスト(overflow-y-auto)が高さを持てず画面外へ
        // 伸び、スクロールできない（連絡先が下で切れる不具合）。
        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <ContactsView
            onComposeTo={(to: EmailAddress) =>
              startCompose({
                kind: "new",
                mode: "plain",
                to: [to],
                cc: [],
                subject: "",
                body: "",
                account: account !== "all" ? account : undefined,
              })
            }
          />
        </div>
      )}
      {view === "drafts" && (
        // 受信箱と同じく作業カラム内のリストとして描画（モーダルではない）。
        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <DraftsPanel
            inline
            open
            onClose={() => setView("mail")}
            onOpenDraft={openDraft}
            onChanged={loadDraftsCount}
          />
        </div>
      )}
      {view === "scheduled" && (
        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <ScheduledPanel inline open onClose={() => setView("mail")} />
        </div>
      )}
      {view === "rules" && (
        <RulesView
          initialDraft={ruleDraft}
          onDraftConsumed={() => setRuleDraft(null)}
        />
      )}
      {view === "triage" && <TriageView />}
      {view === "ailog" && <AiLogView />}
      {view === "logs" && <LogView />}
      {view === "integrations" && (
        <IntegrationsView onOpenSettings={() => setShowSettings(true)} />
      )}
      {view === "projects" && (
        <ProjectsView onOpenEmail={(id) => openEmail(id)} />
      )}
      {view === "todo" && (
        <TodoView
          todos={todos}
          onOpenEmail={(id) => openEmail(id)}
          onSetDue={setTodoDue}
          onSetNote={setTodoNote}
          onToggleDone={setTodoDone}
          onRemove={removeTodoItem}
          issueTargets={todoIssueTargets}
          openProjectTasks={opEnabled ? opTasks : undefined}
          openProjectLoading={opTasksLoading}
          onRefreshOpenProject={opEnabled ? loadOpTasks : undefined}
          openProjectProgress={opEnabled ? opProgress : undefined}
          openProjectProgressLoading={opProgressLoading}
          onRefreshProgress={opEnabled ? loadOpProgress : undefined}
          devlogTasks={devlogEnabled ? devlogTasks : undefined}
          devlogLoading={devlogTasksLoading}
          onRefreshDevlog={devlogEnabled ? loadDevlogTasks : undefined}
          calendarTargets={calendarTargets}
        />
      )}
      {/* classic: 一覧(左)｜本文(右)・幅ドラッグ可変。作成タブが前面の時は
          アンマウントせず CSS で隠すだけ＝一覧のスクロール位置・内部状態を保持し、
          タブを戻しても受信箱が元に戻らない（composer は別レイヤで前面を受け持つ）。 */}
      {view === "mail" && layout === "classic" && (
        <div className={composerActive ? "hidden" : "flex min-h-0 min-w-0 flex-1"}>
          {emailListEl}
          <ResizeHandle onResize={resizeList} />
          {readerEl}
        </div>
      )}
      {/* geek: 一覧(上・件名がずらり)｜本文(下)・高さドラッグ可変。作成中も隠すだけで保持。 */}
      {view === "mail" && layout === "geek" && (
        <div
          ref={geekSplitRef}
          className={
            composerActive ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col"
          }
        >
          {emailListEl}
          <ResizeHandle orientation="horizontal" onResize={resizeListHeight} />
          {readerEl}
        </div>
      )}
      {/* Composers: every compose tab stays mounted so its draft is never lost;
          only the active one (in mail view) is visible. */}
      {composeTabs.map((ct) => (
        <div
          key={ct.id}
          className={
            view === "mail" && activeId === ct.id
              ? "flex min-h-0 min-w-0 flex-1 overflow-hidden"
              : "hidden"
          }
        >
          <ReplyComposer
            init={ct.init}
            accounts={accounts}
            aiConfigured={aiOk}
            onSent={(k) => onSent(k, ct)}
            onClose={() => closeComposeTab(ct.id)}
            onNeedsReauth={() => setShowSettings(true)}
            onSavedDraft={() => onSavedDraft(ct.id)}
            onRetainedFailed={loadDraftsCount}
            minimized={false}
          />
        </div>
      ))}
      </div>

      {toast && (
        <div className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2 animate-slide-up rounded-full bg-fg px-4 py-2 text-sm text-bg shadow-[var(--shadow)]">
          {toast}
        </div>
      )}

      {showSweep && (
        <SweepDialog
          emails={emails}
          accountLabels={
            // どのアカウントのメールかを行ごとに表示（複数アカウント接続時のみ）。
            accounts.length > 1
              ? Object.fromEntries(
                  accounts.map((a) => [a.key, a.address ?? a.label]),
                )
              : null
          }
          onApply={applySweep}
          onClose={() => {
            // スキップでも12時間はスヌーズ（毎回せがまない）。
            localStorage.setItem("asanagi:last-sweep", String(Date.now()));
            setShowSweep(false);
          }}
        />
      )}

      <ConnectionsSettings
        open={showSettings}
        onClose={() => setShowSettings(false)}
        onSaved={setAiOk}
      />
    </div>
  );
}
