import { promises as fs } from "node:fs";
import path from "node:path";
import { isTracked, snapshotLearning } from "./learning-history";
import type {
  AIProvider,
  AISettings,
  EmailSettings,
  MailAccount,
  GmailAccountSettings,
  ImapAccountSettings,
  ImportanceSignal,
  Importance,
  Project,
  ProjectHub,
  ProjectsSettings,
  ExcludedProject,
  ScheduledSend,
  SavedDraft,
  ContactMeta,
  ResolvedContactMeta,
  MailRule,
  RuleCondition,
  RuleAction,
  TodoItem,
  WritingSample,
  AiCacheEntry,
  OpenProjectSettings,
  DevlogSettings,
  NextcloudSettings,
  ObsidianSettings,
  TeamRulesSettings,
} from "@/lib/types";
import type { ThreatSenders } from "./threat";

/**
 * Tiny file-backed JSON store. Good enough for local MVP persistence
 * (mailbox state, scheduled sends, learned importance signals).
 * Swap for a real DB (e.g. a Marketplace Postgres) in a later phase.
 */
// Desktop (Tauri) builds set ASANAGI_DATA_DIR to the OS app-data dir; dev/web
// fall back to ./.data (current behavior unchanged).
const DATA_DIR =
  process.env.ASANAGI_DATA_DIR || path.join(process.cwd(), ".data");

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(path.join(DATA_DIR, file), "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function writeJson<T>(file: string, data: T): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(
    path.join(DATA_DIR, file),
    JSON.stringify(data, null, 2),
    "utf8",
  );
  // Learned state (signals / メモ / 署名 / notes) → local-only git history
  // (best-effort, debounced; secrets & the DB are never tracked). See
  // learning-history.ts. Non-learning files (secrets etc.) are skipped.
  if (isTracked(file)) snapshotLearning();
}

// Exposed so the mock provider can persist mailbox mutations.
export const store = { readJson, writeJson };

// ---------------------------------------------------------------------------
// AI connection settings (BYOK) — stored locally, never leaves the device
// ---------------------------------------------------------------------------
const AI_SETTINGS = "ai-settings.json";

export async function getAISettings(): Promise<AISettings> {
  return readJson<AISettings>(AI_SETTINGS, {});
}

/**
 * Merge a patch into stored AI settings. Keys merge per-provider; passing an
 * empty/blank string for a provider clears that key.
 */
export async function saveAISettings(patch: AISettings): Promise<AISettings> {
  const cur = await getAISettings();
  const next: AISettings = {
    ...cur,
    ...patch,
    keys: { ...(cur.keys ?? {}), ...(patch.keys ?? {}) },
    models: { ...(cur.models ?? {}), ...(patch.models ?? {}) },
    judgmentModels: { ...(cur.judgmentModels ?? {}), ...(patch.judgmentModels ?? {}) },
  };
  if (next.keys) {
    for (const k of Object.keys(next.keys) as AIProvider[]) {
      if (!next.keys[k]?.trim()) delete next.keys[k];
    }
    if (Object.keys(next.keys).length === 0) delete next.keys;
  }
  // 空文字はそのプロバイダのモデル設定を消す（既定に戻す）。マップごと空なら撤去。
  for (const field of ["models", "judgmentModels"] as const) {
    const m = next[field];
    if (m) {
      for (const k of Object.keys(m) as AIProvider[]) {
        if (!m[k]?.trim()) delete m[k];
      }
      if (Object.keys(m).length === 0) delete next[field];
    }
  }
  // Jev key: blank clears it (like the provider keys).
  if (next.jevApiKey !== undefined && !next.jevApiKey.trim())
    delete next.jevApiKey;
  await writeJson(AI_SETTINGS, next);
  return next;
}

// ---------------------------------------------------------------------------
// Email connection settings — stored locally, never leaves the device
// ---------------------------------------------------------------------------
const EMAIL_SETTINGS = "email-settings.json";

export async function getEmailSettings(): Promise<EmailSettings> {
  return readJson<EmailSettings>(EMAIL_SETTINGS, {});
}

/**
 * Merge a patch into stored email settings. Within `gmail` / `imap`, blank
 * strings clear that field (e.g. disconnect = { gmail: { refreshToken: "" } }).
 */
export async function saveEmailSettings(
  patch: EmailSettings,
): Promise<EmailSettings> {
  const cur = await getEmailSettings();
  const next: EmailSettings = { ...cur };
  if (patch.active) next.active = patch.active;
  if (patch.inboxCutoff !== undefined) {
    // Blank clears the horizon (= no limit).
    if (patch.inboxCutoff.trim()) next.inboxCutoff = patch.inboxCutoff.trim();
    else delete next.inboxCutoff;
  }

  for (const section of ["gmail", "imap"] as const) {
    if (!patch[section]) continue;
    const merged: Record<string, string | undefined> = {
      ...(cur[section] ?? {}),
      ...(patch[section] ?? {}),
    };
    for (const k of Object.keys(merged)) {
      if (!merged[k]?.trim()) delete merged[k];
    }
    if (Object.keys(merged).length > 0) {
      next[section] = merged;
    } else {
      delete next[section];
    }
  }

  await writeJson(EMAIL_SETTINGS, next);
  return next;
}

// ---------------------------------------------------------------------------
// Multi-account (docs/11). `settings.accounts[]` is authoritative once present;
// otherwise it is derived from the legacy singular gmail/imap slots. Migration
// keeps the derived ids as "gmail"/"imap" so existing cache rows (`asanagi.db`
// account column), drafts and scheduled sends — all keyed by `{account}/…` —
// stay valid. The add-account UI (Phase 2) is what first persists `accounts[]`;
// from then on that array is the source of truth. The legacy slots are left in
// place for read compatibility and retired later (expand-contract).
// ---------------------------------------------------------------------------

/**
 * Clear-on-blank merge of one account's credential sub-object, mirroring the
 * `saveEmailSettings` semantics: a blank string clears that field (e.g.
 * disconnect = { refreshToken: "" }), and the key is dropped entirely.
 */
function mergeAccountCreds(
  cur: Record<string, string | undefined> | undefined,
  patch: Record<string, string | undefined> | undefined,
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = {
    ...(cur ?? {}),
    ...(patch ?? {}),
  };
  for (const k of Object.keys(merged)) {
    const v = merged[k];
    if (typeof v !== "string" || !v.trim()) delete merged[k];
    else merged[k] = v.trim();
  }
  return merged;
}

/**
 * Derive accounts[] from the legacy singular slots using STORED creds only (no
 * env fallback — env-configured mail has nothing editable to migrate and keeps
 * working through the Phase 1 resolution fallback). Ids follow "gmail"/"imap".
 */
function deriveAccountsFromLegacy(s: EmailSettings): MailAccount[] {
  const out: MailAccount[] = [];
  const g = s.gmail;
  if (g?.clientId && g?.clientSecret && g?.refreshToken) {
    out.push({
      id: "gmail",
      type: "gmail",
      label: "Gmail",
      address: g.address,
      gmail: { ...g },
    });
  }
  const i = s.imap;
  if (i?.host && i?.user && i?.password) {
    out.push({
      id: "imap",
      type: "imap",
      label: i.fromName?.trim() || i.user || "IMAP",
      address: i.user,
      imap: { ...i },
    });
  }
  return out;
}

/**
 * The configured accounts (persisted `accounts[]` when present, else derived
 * from the legacy stored slots). Read-only — does not persist the migration.
 * Returns [] when nothing is stored (caller/UI falls back to mock/env).
 */
export async function listMailAccounts(): Promise<MailAccount[]> {
  const s = await getEmailSettings();
  if (s.accounts?.length) return s.accounts;
  return deriveAccountsFromLegacy(s);
}

/** Stable id for a new account; "{type}-{base36 time}{rand}" avoids collisions. */
function newAccountId(type: "gmail" | "imap"): string {
  return `${type}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Persist the accounts array. This is the write that makes `accounts[]`
 * authoritative; the legacy slots are intentionally left untouched for read
 * compatibility (deriveAccounts prefers accounts[], so they are inert).
 */
async function writeAccounts(accounts: MailAccount[]): Promise<EmailSettings> {
  const cur = await getEmailSettings();
  const next: EmailSettings = { ...cur, accounts };
  await writeJson(EMAIL_SETTINGS, next);
  return next;
}

/** Add a new account (migrating legacy slots into accounts[] on first write). */
export async function addMailAccount(input: {
  type: "gmail" | "imap";
  label?: string;
  address?: string;
  gmail?: Partial<GmailAccountSettings>;
  imap?: Partial<ImapAccountSettings>;
}): Promise<MailAccount> {
  const accounts = [...(await listMailAccounts())];
  const account: MailAccount = {
    id: newAccountId(input.type),
    type: input.type,
    label: input.label?.trim() || (input.type === "gmail" ? "Gmail" : "IMAP"),
    address: input.address?.trim() || undefined,
    ...(input.type === "gmail"
      ? {
          gmail: mergeAccountCreds(
            undefined,
            input.gmail as Record<string, string | undefined>,
          ) as GmailAccountSettings,
        }
      : {
          imap: mergeAccountCreds(
            undefined,
            input.imap as Record<string, string | undefined>,
          ) as ImapAccountSettings,
        }),
  };
  accounts.push(account);
  await writeAccounts(accounts);
  return account;
}

/** Merge a patch into one account by id (blank fields clear). */
export async function updateMailAccount(
  id: string,
  patch: {
    label?: string;
    address?: string;
    gmail?: Partial<GmailAccountSettings>;
    imap?: Partial<ImapAccountSettings>;
  },
): Promise<MailAccount | undefined> {
  const accounts = [...(await listMailAccounts())];
  const idx = accounts.findIndex((a) => a.id === id);
  if (idx === -1) return undefined;
  const a = accounts[idx];
  const next: MailAccount = { ...a };
  if (patch.label !== undefined && patch.label.trim()) next.label = patch.label.trim();
  if (patch.address !== undefined) next.address = patch.address.trim() || undefined;
  if (patch.gmail)
    next.gmail = mergeAccountCreds(
      a.gmail as Record<string, string | undefined> | undefined,
      patch.gmail as Record<string, string | undefined>,
    ) as GmailAccountSettings;
  if (patch.imap)
    next.imap = mergeAccountCreds(
      a.imap as Record<string, string | undefined> | undefined,
      patch.imap as Record<string, string | undefined>,
    ) as ImapAccountSettings;
  accounts[idx] = next;
  await writeAccounts(accounts);
  return next;
}

/** Remove an account by id. Its cached rows are pruned lazily by retention. */
export async function removeMailAccount(id: string): Promise<void> {
  const accounts = await listMailAccounts();
  await writeAccounts(accounts.filter((a) => a.id !== id));
}

/**
 * Which account the mailbox shows: an account id, or "all" (unified) — the
 * successor to the legacy single `active` pin (docs/11). "all"/blank clears it.
 */
export async function setActiveAccountId(id: string): Promise<EmailSettings> {
  // Persist the migration too: once the user picks an active account they are
  // in multi-account mode, where listAccounts honors activeAccountId and the
  // legacy `active` pin is ignored. Without this the selection would be inert
  // while the derived (non-persisted) accounts still ran in legacy mode.
  const accounts = await listMailAccounts();
  const cur = await getEmailSettings();
  const next: EmailSettings = { ...cur, accounts };
  const v = id.trim();
  if (!v || v === "all") delete next.activeAccountId;
  else next.activeAccountId = v;
  await writeJson(EMAIL_SETTINGS, next);
  return next;
}

// ---------------------------------------------------------------------------
// Scheduled sends
// ---------------------------------------------------------------------------
const SCHEDULED = "scheduled.json";

export async function listScheduled(): Promise<ScheduledSend[]> {
  return readJson<ScheduledSend[]>(SCHEDULED, []);
}

export async function addScheduled(item: ScheduledSend): Promise<void> {
  const all = await listScheduled();
  all.push(item);
  await writeJson(SCHEDULED, all);
}

export async function updateScheduled(
  id: string,
  patch: Partial<ScheduledSend>,
): Promise<ScheduledSend | undefined> {
  const all = await listScheduled();
  const idx = all.findIndex((s) => s.id === id);
  if (idx === -1) return undefined;
  all[idx] = { ...all[idx], ...patch };
  await writeJson(SCHEDULED, all);
  return all[idx];
}

/** Return scheduled sends whose time has arrived and are still pending. */
export async function dueScheduled(now = new Date()): Promise<ScheduledSend[]> {
  const all = await listScheduled();
  return all.filter(
    (s) => s.status === "scheduled" && new Date(s.sendAt) <= now,
  );
}

// ---------------------------------------------------------------------------
// Saved drafts (local-first — never pushed to the provider Drafts folder)
// ---------------------------------------------------------------------------
const DRAFTS = "drafts.json";

export async function listDrafts(): Promise<SavedDraft[]> {
  return readJson<SavedDraft[]>(DRAFTS, []);
}

/** Upsert a draft by id (newest content wins). */
export async function saveDraft(draft: SavedDraft): Promise<SavedDraft> {
  const all = await listDrafts();
  const idx = all.findIndex((d) => d.id === draft.id);
  if (idx === -1) all.push(draft);
  else all[idx] = draft;
  await writeJson(DRAFTS, all);
  return draft;
}

export async function deleteDraft(id: string): Promise<void> {
  const all = await listDrafts();
  await writeJson(
    DRAFTS,
    all.filter((d) => d.id !== id),
  );
}

// ---------------------------------------------------------------------------
// 自分用メモ — メール1通ごとの私的メモ。端末内のみ・AIには一切渡さない。
// ---------------------------------------------------------------------------
const NOTES = "notes.json";
type NoteMap = Record<string, { text: string; updatedAt: string }>;

export async function getNote(id: string): Promise<string> {
  const all = await readJson<NoteMap>(NOTES, {});
  return all[id]?.text ?? "";
}

/** Set (or clear, when blank) the private note for one email id. */
export async function setNote(id: string, text: string): Promise<void> {
  const all = await readJson<NoteMap>(NOTES, {});
  if (text.trim())
    all[id] = {
      text: text.slice(0, 4000),
      updatedAt: new Date().toISOString(),
    };
  else delete all[id];
  await writeJson(NOTES, all);
}

/** Ids of emails that have a note — for the list indicator. */
export async function listNoteIds(): Promise<string[]> {
  return Object.keys(await readJson<NoteMap>(NOTES, {}));
}

// ---------------------------------------------------------------------------
// 嗜好プロファイル（AIへのメモ） — 自然文の判定ルール。判定プロンプトに注入。
// docs/02 §5.4 / §6.2。ユーザーが直接編集できる learned instructions。
// ---------------------------------------------------------------------------
const JUDGMENT_PROFILE = "judgment-profile.json";

export async function getJudgmentProfile(): Promise<string> {
  const d = await readJson<{ text: string }>(JUDGMENT_PROFILE, { text: "" });
  return d.text ?? "";
}

export async function saveJudgmentProfile(text: string): Promise<void> {
  await writeJson(JUDGMENT_PROFILE, { text: text.slice(0, 4000) });
}

// ---------------------------------------------------------------------------
// 文章作成メモ（返信・添削のルール） — 判定用とは別枠。返信下書き(reply)と
// 添削(suggest)のプロンプトに注入する、ユーザー自筆の文体ルール。
// 例:「絵文字は使わない」「過剰敬語にしない」「勝手に日程を確約しない」。
// AIが変な修正をしたら1行足すだけで恒久的に反映される（in-context 学習）。
// ---------------------------------------------------------------------------
const WRITING_NOTE = "writing-note.json";

export async function getWritingNote(): Promise<string> {
  const d = await readJson<{ text: string }>(WRITING_NOTE, { text: "" });
  return d.text ?? "";
}

export async function saveWritingNote(text: string): Promise<void> {
  await writeJson(WRITING_NOTE, { text: text.slice(0, 4000) });
}

// ---------------------------------------------------------------------------
// 書き手プロフィール（私について） — 役割・担当・相手との関係など「自分は誰か」。
// 署名（名乗りの1行）や文章作成メモ（文体）とは別枠で、返信・新規作成・添削・
// 案件抽出のプロンプトに背景知識として注入する。ユーザー自筆のみ（AIは書き換えない）。
// 立場は会社ごとに違うので、送信に使うメールアドレスごとに持つ（アカウントIDでは
// なくアドレスで引く＝同じ枠に別アドレスを繋ぎ直しても立場が混ざらない）。
// `text` は v0.5.91 以前の全アドレス共通の1つ。未設定のアドレスの既定値として残す。
// 設計: docs/14-thread-context.md。
// ---------------------------------------------------------------------------
const SELF_PROFILE = "self-profile.json";
type SelfProfileFile = { text?: string; byAddress?: Record<string, string> };
/** `address` is missing only when a Gmail account never reported it. */
type ProfileOwner = { key: string; address?: string };

const profileKey = (o: ProfileOwner) => (o.address ?? o.key).toLowerCase();

export async function getSelfProfile(owner?: ProfileOwner): Promise<string> {
  const d = await readJson<SelfProfileFile>(SELF_PROFILE, {});
  const own = owner && d.byAddress?.[profileKey(owner)];
  // "" is a deliberate choice (cleared), so only a missing entry falls back.
  return own ?? d.text ?? "";
}

export async function saveSelfProfile(owner: ProfileOwner, text: string): Promise<void> {
  const d = await readJson<SelfProfileFile>(SELF_PROFILE, {});
  await writeJson(SELF_PROFILE, {
    ...d,
    byAddress: { ...d.byAddress, [profileKey(owner)]: text.slice(0, 2000) },
  });
}

// ---------------------------------------------------------------------------
// 返信文体の教師データ（個人的無意識）— AIの下書きと、ユーザーが実際に送った
// 自筆部分のペア。差分がそのまま「このユーザーはAIのどこを直すか」の教師信号。
// 判定学習(signals)と同じく pull 型: ここでは素材を貯めるだけで、LLMに勝手に
// 抽出・上書きさせない（ユーザー自身の CLAUDE.md「自動生成＋高頻度review 禁止」
// に沿う）。本文を含むため **ローカル専用** — 学習履歴gitのTRACKEDに載せない
// ので端末外に出ない。昇格(B)は別UIで writing-note に1行足す形。
// ---------------------------------------------------------------------------
const WRITING_SAMPLES = "writing-samples.json";
const WRITING_SAMPLES_CAP = 500; // keep the most recent N (bounded local set)

export async function listWritingSamples(): Promise<WritingSample[]> {
  return readJson<WritingSample[]>(WRITING_SAMPLES, []);
}

export async function recordWritingSample(
  sample: Pick<WritingSample, "account" | "subject" | "ai" | "final">,
): Promise<void> {
  const ai = (sample.ai ?? "").trim();
  const final = (sample.final ?? "").trim();
  // Only a real AI-assisted reply with user-visible text is a teacher signal.
  if (!ai || !final) return;
  const all = await listWritingSamples();
  all.push({
    account: sample.account,
    subject: sample.subject,
    ai,
    final,
    edited: ai !== final, // false = sent the AI draft verbatim (positive signal)
    at: new Date().toISOString(),
  });
  // Cap to the most recent N so the local file can't grow without bound.
  await writeJson(WRITING_SAMPLES, all.slice(-WRITING_SAMPLES_CAP));
}

/** Drop one sample (by its `at` timestamp) — used once it's been ruled/dismissed. */
export async function removeWritingSample(at: string): Promise<void> {
  if (!at) return;
  const all = await listWritingSamples();
  await writeJson(
    WRITING_SAMPLES,
    all.filter((x) => x.at !== at),
  );
}

// ---------------------------------------------------------------------------
// プロジェクト・ハブ — AI抽出した案件一覧（pull型）。実データはローカルのみ。
// ---------------------------------------------------------------------------
const PROJECTS = "projects.json";

export async function getProjectHub(): Promise<ProjectHub> {
  return readJson<ProjectHub>(PROJECTS, { projects: [] });
}

export async function saveProjectHub(hub: ProjectHub): Promise<void> {
  await writeJson(PROJECTS, hub);
}

// プロジェクト表示設定（誰待ちの強調しきい値など）。local-first・端末内のみ。
const PROJECTS_SETTINGS = "projects-settings.json";
/** 誰待ち強調しきい値の既定（日）と範囲。 */
export const STALLED_DAYS_DEFAULT = 3;
const STALLED_DAYS_MIN = 1;
const STALLED_DAYS_MAX = 60;

/** 滞留日数を既定込みで正規化（1〜60の整数、未設定/不正は既定）。 */
export function normalizeStalledDays(v: unknown): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return STALLED_DAYS_DEFAULT;
  return Math.max(STALLED_DAYS_MIN, Math.min(STALLED_DAYS_MAX, n));
}

export async function getProjectsSettings(): Promise<Required<ProjectsSettings>> {
  const s = await readJson<ProjectsSettings>(PROJECTS_SETTINGS, {});
  return { stalledDays: normalizeStalledDays(s.stalledDays) };
}

export async function saveProjectsSettings(
  patch: ProjectsSettings,
): Promise<Required<ProjectsSettings>> {
  const next: ProjectsSettings = {
    stalledDays: normalizeStalledDays(patch.stalledDays),
  };
  await writeJson(PROJECTS_SETTINGS, next);
  return { stalledDays: next.stalledDays! };
}

// 除外した案件の学習（無関係な案件を今後の生成から弾く）。
const EXCLUDED_PROJECTS = "excluded-projects.json";

/** 正規化: 記号・空白を除いて比較しやすくする（org/name のゆらぎ対策）。 */
function normProject(s: string): string {
  return (s ?? "")
    .toLowerCase()
    .replace(/[\s/／・（）()、,，。.．\-–—_|]/g, "");
}

export async function listExcludedProjects(): Promise<ExcludedProject[]> {
  return readJson<ExcludedProject[]>(EXCLUDED_PROJECTS, []);
}

/** この案件を除外として学習（案件名＋相手先org）。同じ key は上書き。 */
export async function addExcludedProject(
  project: Pick<Project, "name" | "parties">,
  now = new Date(),
): Promise<ExcludedProject[]> {
  const rows = await readJson<ExcludedProject[]>(EXCLUDED_PROJECTS, []);
  const key = normProject(project.name);
  if (!key) return rows;
  const orgs = Array.from(
    new Set(
      (project.parties ?? []).map((p) => normProject(p.org)).filter(Boolean),
    ),
  );
  const entry: ExcludedProject = {
    key,
    label: project.name,
    orgs,
    addedAt: now.toISOString(),
  };
  const idx = rows.findIndex((r) => r.key === key);
  if (idx >= 0) rows[idx] = entry;
  else rows.push(entry);
  await writeJson(EXCLUDED_PROJECTS, rows);
  return rows;
}

/** 除外を1件解除（key 指定）。 */
export async function removeExcludedProject(
  key: string,
): Promise<ExcludedProject[]> {
  const rows = await readJson<ExcludedProject[]>(EXCLUDED_PROJECTS, []);
  const kept = rows.filter((r) => r.key !== key);
  if (kept.length !== rows.length) await writeJson(EXCLUDED_PROJECTS, kept);
  return kept;
}

/** 全解除。 */
export async function clearExcludedProjects(): Promise<void> {
  await writeJson(EXCLUDED_PROJECTS, []);
}

/**
 * この案件が除外対象か（生成後の post-filter 用）。案件名の完全一致、または相手先org
 * の部分一致（3文字以上）で判定。再生成で名前が言い換わっても org で弾ける。
 */
export function isProjectExcluded(
  project: Pick<Project, "name" | "parties">,
  rules: ExcludedProject[],
): boolean {
  if (rules.length === 0) return false;
  const pn = normProject(project.name);
  const porgs = (project.parties ?? [])
    .map((p) => normProject(p.org))
    .filter(Boolean);
  return rules.some((r) => {
    if (pn && r.key && pn === r.key) return true;
    return r.orgs.some(
      (ro) =>
        ro.length >= 3 &&
        porgs.some((po) => po.includes(ro) || ro.includes(po)),
    );
  });
}

// ---------------------------------------------------------------------------
// AI返信での「自分の名乗り／署名」。アカウント別（gmail / imap 等）に、返信を
// 誰として書くかをAIに伝える。スレッド履歴の送信者名が別人でも、返信者は
// 「そのアカウントの本人」であることを明示するために使う。
// ---------------------------------------------------------------------------
const REPLY_SIGNATURES = "reply-signatures.json";

export async function getReplySignatures(): Promise<Record<string, string>> {
  return readJson<Record<string, string>>(REPLY_SIGNATURES, {});
}

export async function getReplySignature(account?: string): Promise<string> {
  if (!account) return "";
  const all = await getReplySignatures();
  return all[account] ?? "";
}

export async function saveReplySignature(
  account: string,
  text: string,
): Promise<void> {
  const all = await getReplySignatures();
  const trimmed = text.slice(0, 2000);
  if (trimmed.trim()) all[account] = trimmed;
  else delete all[account]; // 空 = そのアカウントの設定を消す
  await writeJson(REPLY_SIGNATURES, all);
}

// ---------------------------------------------------------------------------
// Learned importance signals (seed of the per-user knowledge base)
// ---------------------------------------------------------------------------
const SIGNALS = "signals.json";

export async function listSignals(): Promise<ImportanceSignal[]> {
  return readJson<ImportanceSignal[]>(SIGNALS, []);
}

/**
 * Record user feedback about an email's importance. Reinforces a sender
 * signal (and a domain signal) so future classification learns the user's
 * preferences over time.
 */
export async function recordImportanceFeedback(
  fromEmail: string,
  importance: Importance,
  projectKey?: string,
  now = new Date(),
  opts?: { senderOnly?: boolean },
): Promise<void> {
  const signals = await listSignals();
  const domain = fromEmail.includes("@") ? fromEmail.split("@")[1] : "";

  const upsert = (pattern: string, kind: ImportanceSignal["kind"]) => {
    if (!pattern) return;
    const existing = signals.find(
      (s) => s.kind === kind && s.pattern === pattern,
    );
    if (existing) {
      // If the user flips their judgment, move toward the new label and reset weight.
      if (existing.importance === importance) {
        existing.weight += 1;
      } else {
        existing.importance = importance;
        existing.weight = 1;
      }
      existing.updatedAt = now.toISOString();
    } else {
      signals.push({
        id: `${kind}:${pattern}:${now.getTime()}`,
        pattern,
        kind,
        importance,
        weight: 1,
        updatedAt: now.toISOString(),
      });
    }
  };

  // For a project-scoped mail (GitHub repo notification etc.), learn ONLY the
  // project — the shared sender (notifications@github.com) is not a meaningful
  // importance unit, and learning it would wrongly bias every other repo. For
  // normal mail, learn the sender + domain as before.
  if (projectKey) {
    upsert(projectKey, "project");
  } else {
    upsert(fromEmail, "sender");
    // senderOnly=ドメインには一般化しない。暗黙の正シグナル（返信＝重要）では、
    // 1通の相手に返信しただけで gmail.com など共有ドメイン全体を「重要」に昇格させ
    // ないため（sweep の domain 過剰一般化と同型の罠を避ける）。明示フィードバックは
    // 従来どおり sender+domain を学習する。
    if (!opts?.senderOnly) upsert(domain, "domain");
  }
  await writeJson(SIGNALS, signals);
}

// ---------------------------------------------------------------------------
// 迷惑メール報告の学習 — ユーザーが「迷惑メール/フィッシング」と報告した差出人/
// ドメインを憶えて、以降そのメールを危険として自動フラグ（detectThreat が参照）。
// ---------------------------------------------------------------------------
const THREAT_SENDERS = "threat-senders.json";

interface ThreatSenderEntry {
  pattern: string;
  kind: "sender" | "domain";
  weight: number;
  updatedAt: string;
}

export async function listThreatSenders(): Promise<ThreatSenders> {
  const rows = await readJson<ThreatSenderEntry[]>(THREAT_SENDERS, []);
  return {
    senders: new Set(
      rows.filter((r) => r.kind === "sender").map((r) => r.pattern),
    ),
    domains: new Set(
      rows.filter((r) => r.kind === "domain").map((r) => r.pattern),
    ),
  };
}

/** Remember "this sender is spam/phishing" (sender + domain). */
export async function recordThreatReport(
  fromEmail: string,
  now = new Date(),
): Promise<void> {
  const rows = await readJson<ThreatSenderEntry[]>(THREAT_SENDERS, []);
  const domain = fromEmail.includes("@") ? fromEmail.split("@")[1] : "";
  const upsert = (pattern: string, kind: ThreatSenderEntry["kind"]) => {
    if (!pattern) return;
    const ex = rows.find((r) => r.kind === kind && r.pattern === pattern);
    if (ex) {
      ex.weight += 1;
      ex.updatedAt = now.toISOString();
    } else {
      rows.push({ pattern, kind, weight: 1, updatedAt: now.toISOString() });
    }
  };
  upsert(fromEmail, "sender");
  upsert(domain, "domain");
  await writeJson(THREAT_SENDERS, rows);
}

// 安全な差出人（誤検知の打ち消し）。「問題無し」で登録し、以降 detectThreat が
// この送信者/ドメインを危険と判定しない（ブランド偽装ヒューリスティックも上書き）。
const SAFE_SENDERS = "safe-senders.json";

export async function listSafeSenders(): Promise<ThreatSenders> {
  const rows = await readJson<ThreatSenderEntry[]>(SAFE_SENDERS, []);
  return {
    senders: new Set(
      rows.filter((r) => r.kind === "sender").map((r) => r.pattern),
    ),
    domains: new Set(
      rows.filter((r) => r.kind === "domain").map((r) => r.pattern),
    ),
  };
}

/**
 * 「問題無し」: この差出人を安全として学習（sender + domain）。同時に、誤って
 * 迷惑報告済みなら threat-senders から取り除く（フラグを確実に消す）。
 */
export async function recordSafeSender(
  fromEmail: string,
  now = new Date(),
): Promise<void> {
  const addr = fromEmail.toLowerCase();
  const domain = addr.includes("@") ? addr.split("@")[1] : "";
  const rows = await readJson<ThreatSenderEntry[]>(SAFE_SENDERS, []);
  const upsert = (pattern: string, kind: ThreatSenderEntry["kind"]) => {
    if (!pattern) return;
    const ex = rows.find((r) => r.kind === kind && r.pattern === pattern);
    if (ex) {
      ex.weight += 1;
      ex.updatedAt = now.toISOString();
    } else {
      rows.push({ pattern, kind, weight: 1, updatedAt: now.toISOString() });
    }
  };
  upsert(addr, "sender");
  upsert(domain, "domain");
  await writeJson(SAFE_SENDERS, rows);

  // Un-flag: drop this sender/domain from any prior spam report.
  const threat = await readJson<ThreatSenderEntry[]>(THREAT_SENDERS, []);
  const kept = threat.filter(
    (r) =>
      r.pattern !== addr && r.pattern !== fromEmail && r.pattern !== domain,
  );
  if (kept.length !== threat.length) await writeJson(THREAT_SENDERS, kept);

  // Marking safe is retroactive: drop any learned archive/trash rule for this
  // sender (and its domain) so protection also undoes past pollution. Without
  // this, a stale rule lingers after the sender is protected.
  await dropSweepActionsFor(addr);
}

// ---------------------------------------------------------------------------
// 朝の一凪の「処分アクション」学習 — importance(low) だけでは archive と trash を
// 区別できず、毎回「アーカイブ→ゴミ箱」を押し直す羽目になる。送信者/ドメイン
// ごとに“実際に選んだ処分”を憶えて次回の既定にする。
// ---------------------------------------------------------------------------
const SWEEP_ACTIONS = "sweep-actions.json";

export type SweepLearnAction = "archive" | "trash";

export interface SweepActionSignal {
  pattern: string;
  kind: "sender" | "domain";
  action: SweepLearnAction;
  /** How many times the user confirmed this disposal. */
  weight: number;
  updatedAt: string;
}

export async function listSweepActions(): Promise<SweepActionSignal[]> {
  return readJson<SweepActionSignal[]>(SWEEP_ACTIONS, []);
}

/** Remember "this sender's mail goes to archive / trash" (sender + domain). */
export async function recordSweepAction(
  fromEmail: string,
  action: SweepLearnAction,
  now = new Date(),
): Promise<void> {
  // 自動アーカイブ学習は撤去（ユーザー方針 2026-12-16:「アーカイブしたら今後も
  // アーカイブする」は不要）。アーカイブは「この1通を今すぐ片付ける」だけの手動
  // 操作に戻し、送信者の処分ルールとしては一切学習しない。これで「返信・手動
  // アーカイブのたびに相手が受信トレイから消える」が構造的に起きなくなる。重要な
  // 相手は color Rules（連絡先ラベル）で目立たせる方針。学習するのは迷惑メール
  // (trash) のみ。
  if (action !== "trash") return;
  // Safe-senders are a HARD allow-list: never learn a disposal rule for them.
  // Without this, archiving one of their mails (manually or via the sweep
  // "apply") silently re-learns the very archive rule the allow-list exists to
  // prevent — so "delete the rule" never sticks and an important sender keeps
  // getting an archive rule re-added (実害: 重要な相手が繰り返し消える). The
  // single write path for sweep rules is here, so guarding here covers every
  // caller (learn route・apply).
  const safe = await listSafeSenders();
  const addrLc = fromEmail.toLowerCase();
  const domLc = addrLc.includes("@") ? addrLc.split("@")[1] : "";
  if (
    safe.senders.has(fromEmail) ||
    safe.senders.has(addrLc) ||
    (domLc && safe.domains.has(domLc))
  ) {
    return;
  }
  const all = await listSweepActions();
  const domain = fromEmail.includes("@") ? fromEmail.split("@")[1] : "";
  const upsert = (pattern: string, kind: SweepActionSignal["kind"]) => {
    if (!pattern) return;
    const ex = all.find((s) => s.kind === kind && s.pattern === pattern);
    if (ex) {
      // Same choice → more confident; changed mind → the new one wins.
      if (ex.action === action) ex.weight += 1;
      else {
        ex.action = action;
        ex.weight = 1;
      }
      ex.updatedAt = now.toISOString();
    } else {
      all.push({
        pattern,
        kind,
        action,
        weight: 1,
        updatedAt: now.toISOString(),
      });
    }
  };
  upsert(fromEmail, "sender");
  // ドメイン全体への一般化は trash（迷惑ドメイン）のときだけ。archive は「この1通を
  // 片付けた」の意で、会社の1人をアーカイブしただけでドメイン全体を自動アーカイブ
  // すると、同じ会社の重要送信者まで受信トレイから消える事故になる（実害あり）。
  // archive は sender 単位に留める。
  if (action === "trash") upsert(domain, "domain");
  await writeJson(SWEEP_ACTIONS, all);
}

/** Drop any learned archive/trash rule for this sender and its domain. Used when
 *  a sender is marked safe, so the allow-list also clears past pollution. */
export async function dropSweepActionsFor(fromEmail: string): Promise<number> {
  const addr = fromEmail.toLowerCase();
  const domain = addr.includes("@") ? addr.split("@")[1] : "";
  const all = await listSweepActions();
  const kept = all.filter(
    (s) =>
      !(s.kind === "sender" && s.pattern.toLowerCase() === addr) &&
      !(s.kind === "domain" && !!domain && s.pattern.toLowerCase() === domain),
  );
  if (kept.length !== all.length) await writeJson(SWEEP_ACTIONS, kept);
  return all.length - kept.length;
}

/** Purge every learned disposal rule that targets a current safe-sender — by
 *  exact sender, by safe domain, or a sender whose domain is safe. Run on each
 *  sweep so pre-existing pollution self-heals with no manual deletion (the
 *  allow-list becomes authoritative over learned rules, permanently). Returns
 *  how many rules were removed. */
export async function reconcileSweepActionsWithSafe(): Promise<number> {
  const safe = await listSafeSenders();
  if (!safe.senders.size && !safe.domains.size) return 0;
  const safeSender = (p: string) =>
    safe.senders.has(p) || safe.senders.has(p.toLowerCase());
  const safeDomain = (d: string) =>
    !!d && (safe.domains.has(d) || safe.domains.has(d.toLowerCase()));
  const all = await listSweepActions();
  const kept = all.filter((s) => {
    if (s.kind === "domain") return !safeDomain(s.pattern);
    // sender rule: drop if the sender itself is safe, or its domain is safe.
    const dom = s.pattern.includes("@")
      ? s.pattern.split("@")[1].toLowerCase()
      : "";
    return !safeSender(s.pattern) && !safeDomain(dom);
  });
  if (kept.length !== all.length) await writeJson(SWEEP_ACTIONS, kept);
  return all.length - kept.length;
}

/** Learned disposal for this sender (sender wins over domain); undefined = unknown.
 *  Domain-level generalization applies to **trash only** (spam domains), matching
 *  recordSweepAction which only ever writes a domain row for trash. A single
 *  colleague archived must never auto-archive the whole company domain — that
 *  buried important senders in the same domain (実害あり). This also neutralizes any
 *  legacy `domain×archive` rows left in the store by older code. */
export function guessSweepAction(
  fromEmail: string,
  all: SweepActionSignal[],
): SweepLearnAction | undefined {
  const domain = fromEmail.includes("@") ? fromEmail.split("@")[1] : "";
  const sender = all.find(
    (s) => s.kind === "sender" && s.pattern === fromEmail,
  );
  if (sender) return sender.action;
  const dom = all.find((s) => s.kind === "domain" && s.pattern === domain);
  return dom?.action === "trash" ? "trash" : undefined;
}

/** A fast, non-AI heuristic guess using learned signals only. */
export function guessFromSignals(
  fromEmail: string,
  signals: ImportanceSignal[],
  projectKey?: string,
): Importance | undefined {
  // Most specific first: project (repo) > sender > domain. So a per-project
  // rule overrides a broad「github.com は低」and vice-versa.
  if (projectKey) {
    const proj = signals.find(
      (s) => s.kind === "project" && s.pattern === projectKey,
    );
    if (proj) return proj.importance;
  }
  const domain = fromEmail.includes("@") ? fromEmail.split("@")[1] : "";
  const sender = signals.find(
    (s) => s.kind === "sender" && s.pattern === fromEmail,
  );
  if (sender) return sender.importance;
  const dom = signals.find((s) => s.kind === "domain" && s.pattern === domain);
  if (dom) return dom.importance;
  return undefined;
}

// ---------------------------------------------------------------------------
// 朝の一掃: 判断済みメールID — 一度さばいた（残す含む）メールは再提示しない。
// 毎回の再判定を防ぎAIコストを抑える＋「永遠に出てくる」解消。直近に絞る。
// ---------------------------------------------------------------------------
const SWEPT_IDS = "swept-ids.json";
const SWEPT_CAP = 8000;

export async function getSweptIds(): Promise<Set<string>> {
  return new Set(await readJson<string[]>(SWEPT_IDS, []));
}

export async function addSweptIds(ids: string[]): Promise<void> {
  if (!ids.length) return;
  const cur = await readJson<string[]>(SWEPT_IDS, []);
  // 新しいものを末尾に積み、上限超過分は古いものから捨てる。
  const merged = [...cur.filter((id) => !ids.includes(id)), ...ids];
  await writeJson(SWEPT_IDS, merged.slice(-SWEPT_CAP));
}

// ── 連絡先メタデータ（ラベル/会社名/敬称/タグ）─────────────────────────
// 会社(ドメイン)単位を既定に、個人(アドレス)単位で上書き。実メールの宛名に
// 使うため creation は禁止（署名どおり／手入力のみ）。
const CONTACT_META = "contact-meta.json";

function domainOf(email: string): string {
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1).toLowerCase() : "";
}

export async function listContactMeta(): Promise<ContactMeta[]> {
  return readJson<ContactMeta[]>(CONTACT_META, []);
}

/**
 * Upsert one entry (matched by scope+key). An entry with no meaningful fields
 * (no label/company/honorific/tags) is removed instead — so clearing the form
 * deletes the row rather than leaving an empty shell.
 */
export async function saveContactMeta(
  entry: Omit<ContactMeta, "updatedAt">,
  now = new Date(),
): Promise<ContactMeta[]> {
  const rows = await readJson<ContactMeta[]>(CONTACT_META, []);
  const key = entry.scope === "domain" ? entry.key.toLowerCase() : entry.key;
  const tags = (entry.tags ?? []).map((t) => t.trim()).filter(Boolean);
  const empty =
    !entry.label &&
    !entry.company?.trim() &&
    !entry.honorific?.trim() &&
    !entry.color &&
    tags.length === 0;
  const idx = rows.findIndex((r) => r.scope === entry.scope && r.key === key);
  if (empty) {
    if (idx >= 0) rows.splice(idx, 1);
  } else {
    const next: ContactMeta = {
      key,
      scope: entry.scope,
      label: entry.label,
      company: entry.company?.trim() || undefined,
      honorific: entry.honorific?.trim() || undefined,
      tags: tags.length ? tags : undefined,
      color: entry.color,
      aiSuggested: entry.aiSuggested,
      updatedAt: now.toISOString(),
    };
    if (idx >= 0) rows[idx] = next;
    else rows.push(next);
  }
  await writeJson(CONTACT_META, rows);
  return rows;
}

/** Merge the company(domain) defaults with the person override for one address. */
export async function resolveContactMeta(
  email: string,
): Promise<ResolvedContactMeta> {
  const rows = await readJson<ContactMeta[]>(CONTACT_META, []);
  const dom = domainOf(email);
  const domain = rows.find((r) => r.scope === "domain" && r.key === dom);
  const person = rows.find(
    (r) => r.scope === "person" && r.key.toLowerCase() === email.toLowerCase(),
  );
  return {
    label: person?.label ?? domain?.label,
    company: person?.company ?? domain?.company,
    honorific: person?.honorific ?? domain?.honorific,
    tags: [...(domain?.tags ?? []), ...(person?.tags ?? [])],
    color: person?.color ?? domain?.color,
  };
}

// ── メール仕分けルール（Mac メール風 Rules）──────────────────────────
// 条件に合うメールへアクション（v1 は色付け）を適用する。local-first: .data のみ。
const RULES = "mail-rules.json";

/** 全ルールを優先度順（order 昇順＝上が先）で返す。 */
export async function listRules(): Promise<MailRule[]> {
  const rows = await readJson<MailRule[]>(RULES, []);
  return rows.slice().sort((a, b) => a.order - b.order);
}

/**
 * ルールを 1 件 upsert（id で突合）。id 無し＝新規作成（末尾の order を採番）。
 * 条件が空のルールは保存しない（＝全メールに当たってしまうのを防ぐ）。
 */
export async function saveRule(
  input: {
    id?: string;
    name: string;
    enabled?: boolean;
    match: "all" | "any";
    conditions: RuleCondition[];
    actions: RuleAction[];
  },
  now = new Date(),
): Promise<MailRule[]> {
  const rows = await readJson<MailRule[]>(RULES, []);
  const idx = input.id ? rows.findIndex((r) => r.id === input.id) : -1;
  const order =
    idx >= 0
      ? rows[idx].order
      : rows.reduce((m, r) => Math.max(m, r.order), -1) + 1;
  const next: MailRule = {
    id: input.id && idx >= 0 ? input.id : crypto.randomUUID(),
    name: input.name.trim() || "ルール",
    enabled: input.enabled ?? true,
    match: input.match,
    conditions: input.conditions,
    actions: input.actions,
    order,
    updatedAt: now.toISOString(),
  };
  if (idx >= 0) rows[idx] = next;
  else rows.push(next);
  await writeJson(RULES, rows);
  return listRules();
}

/** ルールを 1 件削除。 */
export async function deleteRule(id: string): Promise<MailRule[]> {
  const rows = await readJson<MailRule[]>(RULES, []);
  const next = rows.filter((r) => r.id !== id);
  await writeJson(RULES, next);
  return listRules();
}

/** 並べ替え＝優先度変更。渡された id 順に order を振り直す（未知 id は無視）。 */
export async function reorderRules(ids: string[]): Promise<MailRule[]> {
  const rows = await readJson<MailRule[]>(RULES, []);
  const rank = new Map(ids.map((id, i) => [id, i]));
  for (const r of rows) {
    const i = rank.get(r.id);
    if (i !== undefined) r.order = i;
  }
  await writeJson(RULES, rows);
  return listRules();
}

// ルール自動適用の基準点（アカウント別・最後に処理した受信メールの日時 ISO）。
// 受信時の star/todo 自動適用を「この時刻より後に届いたメール」だけに限定し、
// 初回同期やキャッシュ再構築で受信箱全体に一括適用してしまう事故を防ぐ。
const RULES_AUTO = "mail-rules-auto.json";

export async function getRulesAutoMark(): Promise<Record<string, string>> {
  return readJson<Record<string, string>>(RULES_AUTO, {});
}

export async function setRulesAutoMark(
  account: string,
  iso: string,
): Promise<void> {
  const marks = await readJson<Record<string, string>>(RULES_AUTO, {});
  marks[account] = iso;
  await writeJson(RULES_AUTO, marks);
}

// ── TODO（「あとで」）───────────────────────────────────────────────
// メールを後で対応するタスクとして保持。local-first: .data のみ。
const TODOS = "todos.json";

export async function listTodos(): Promise<TodoItem[]> {
  return readJson<TodoItem[]>(TODOS, []);
}

/** Add a todo (no-op if the same email is already a todo — keeps existing due/done). */
export async function addTodo(
  item: Omit<TodoItem, "createdAt">,
  now = new Date(),
): Promise<TodoItem[]> {
  const rows = await readJson<TodoItem[]>(TODOS, []);
  if (!rows.some((r) => r.id === item.id)) {
    rows.push({ ...item, createdAt: now.toISOString() });
    await writeJson(TODOS, rows);
  }
  return rows;
}

/** Merge fields (due / done / note) into an existing todo. */
export async function updateTodo(
  id: string,
  patch: Partial<Pick<TodoItem, "due" | "done" | "note">>,
  now = new Date(),
): Promise<TodoItem[]> {
  const rows = await readJson<TodoItem[]>(TODOS, []);
  const row = rows.find((r) => r.id === id);
  if (row) {
    if ("due" in patch) row.due = patch.due || undefined;
    if ("note" in patch) row.note = patch.note?.trim() || undefined;
    if ("done" in patch) {
      row.done = patch.done || undefined;
      row.doneAt = patch.done ? now.toISOString() : undefined;
    }
    await writeJson(TODOS, rows);
  }
  return rows;
}

export async function removeTodo(id: string): Promise<TodoItem[]> {
  const rows = await readJson<TodoItem[]>(TODOS, []);
  const kept = rows.filter((r) => r.id !== id);
  if (kept.length !== rows.length) await writeJson(TODOS, kept);
  return kept;
}

/** Record the OpenProject work package created for a todo (link + id). */
export async function setTodoOpLink(
  id: string,
  opWorkPackageId: string,
  opUrl: string,
): Promise<TodoItem[]> {
  const rows = await readJson<TodoItem[]>(TODOS, []);
  const row = rows.find((r) => r.id === id);
  if (row) {
    row.opWorkPackageId = opWorkPackageId;
    row.opUrl = opUrl;
    await writeJson(TODOS, rows);
  }
  return rows;
}

// ── OpenProject: メール/スレッド ↔ WP リンク ──────────────────────────
// 本文に「このメールのタスク（状態・期限）」チップを出すための紐付け。キーは
// TODO と同じ名前空間（スレッド= `{account}/thread:{threadId}` / メール= メールID）。
// 起票（reader の「起票」や TODO からの送信）時に記録し、表示時に状態を取りに行く。
const OPENPROJECT_LINKS = "openproject-links.json";
export type OpLink = { wpId: number; url: string; at: string };
type OpLinkMap = Record<string, OpLink>;

/** 指定キー群に紐づく WP リンクだけを返す（無いキーは含めない）。 */
export async function getOpLinks(
  keys: string[],
): Promise<Record<string, OpLink>> {
  const all = await readJson<OpLinkMap>(OPENPROJECT_LINKS, {});
  const out: Record<string, OpLink> = {};
  for (const k of keys) if (all[k]) out[k] = all[k];
  return out;
}

/** メール/スレッドキー → WP の紐付けを記録（起票成功時）。 */
export async function setOpLink(
  key: string,
  wpId: number,
  url: string,
): Promise<void> {
  const all = await readJson<OpLinkMap>(OPENPROJECT_LINKS, {});
  all[key] = { wpId, url, at: new Date().toISOString() };
  await writeJson(OPENPROJECT_LINKS, all);
}

// ── OpenProject 連携設定 ─────────────────────────────────────────────
// 接続情報（URL・APIキー・既定プロジェクト）。APIキーは端末外に出さない。
const OPENPROJECT_SETTINGS = "openproject-settings.json";

export async function getOpenProjectSettings(): Promise<OpenProjectSettings> {
  return readJson<OpenProjectSettings>(OPENPROJECT_SETTINGS, {});
}

/**
 * Merge a patch into stored OpenProject settings. A blank string clears that
 * field (e.g. disconnect = { apiKey: "" }); undefined leaves it untouched.
 */
export async function saveOpenProjectSettings(
  patch: OpenProjectSettings,
): Promise<OpenProjectSettings> {
  const cur = await getOpenProjectSettings();
  const next: OpenProjectSettings = { ...cur };
  const merge = (k: keyof OpenProjectSettings, v: string | undefined) => {
    if (v === undefined) return;
    if (v.trim()) next[k] = v.trim();
    else delete next[k];
  };
  merge("baseUrl", patch.baseUrl);
  merge("apiKey", patch.apiKey);
  merge("projectId", patch.projectId);
  merge("projectName", patch.projectName);
  await writeJson(OPENPROJECT_SETTINGS, next);
  return next;
}

/** Record the OpenProject/devlog issue created for a todo (link + key). */
export async function setTodoDevlogLink(
  id: string,
  devlogIssueKey: string,
  devlogUrl: string,
): Promise<TodoItem[]> {
  const rows = await readJson<TodoItem[]>(TODOS, []);
  const row = rows.find((r) => r.id === id);
  if (row) {
    row.devlogIssueKey = devlogIssueKey;
    row.devlogUrl = devlogUrl;
    await writeJson(TODOS, rows);
  }
  return rows;
}

// ── devlog 連携設定 ─────────────────────────────────────────────────
// 接続情報（URL・MCPトークン・既定プロジェクトキー）。トークンは端末外に出さない。
const DEVLOG_SETTINGS = "devlog-settings.json";

export async function getDevlogSettings(): Promise<DevlogSettings> {
  return readJson<DevlogSettings>(DEVLOG_SETTINGS, {});
}

/**
 * Merge a patch into stored devlog settings. A blank string clears that field
 * (e.g. disconnect = { token: "" }); undefined leaves it untouched.
 */
export async function saveDevlogSettings(
  patch: DevlogSettings,
): Promise<DevlogSettings> {
  const cur = await getDevlogSettings();
  const next: DevlogSettings = { ...cur };
  const merge = (k: keyof DevlogSettings, v: string | undefined) => {
    if (v === undefined) return;
    if (v.trim()) next[k] = v.trim();
    else delete next[k];
  };
  merge("baseUrl", patch.baseUrl);
  merge("token", patch.token);
  merge("projectKey", patch.projectKey);
  merge("projectName", patch.projectName);
  await writeJson(DEVLOG_SETTINGS, next);
  return next;
}

/** Record the Nextcloud calendar event created for a todo (VEVENT UID). */
export async function setTodoNcEvent(
  id: string,
  ncEventUid: string,
): Promise<TodoItem[]> {
  const rows = await readJson<TodoItem[]>(TODOS, []);
  const row = rows.find((r) => r.id === id);
  if (row) {
    row.ncEventUid = ncEventUid;
    await writeJson(TODOS, rows);
  }
  return rows;
}

/** Record the Google Calendar event created for a todo (event id + link). */
export async function setTodoGcalEvent(
  id: string,
  gcalEventId: string,
  gcalUrl?: string,
): Promise<TodoItem[]> {
  const rows = await readJson<TodoItem[]>(TODOS, []);
  const row = rows.find((r) => r.id === id);
  if (row) {
    row.gcalEventId = gcalEventId;
    if (gcalUrl) row.gcalUrl = gcalUrl;
    await writeJson(TODOS, rows);
  }
  return rows;
}

// ── Nextcloud 連携設定 ───────────────────────────────────────────────
// 接続情報（URL・ユーザー・アプリパスワード・対象カレンダー）。app-password は端末外に出さない。
const NEXTCLOUD_SETTINGS = "nextcloud-settings.json";

export async function getNextcloudSettings(): Promise<NextcloudSettings> {
  return readJson<NextcloudSettings>(NEXTCLOUD_SETTINGS, {});
}

/**
 * Merge a patch into stored Nextcloud settings. A blank string clears that field
 * (e.g. disconnect = { appPassword: "" }); undefined leaves it untouched.
 */
export async function saveNextcloudSettings(
  patch: NextcloudSettings,
): Promise<NextcloudSettings> {
  const cur = await getNextcloudSettings();
  const next: NextcloudSettings = { ...cur };
  const merge = (k: keyof NextcloudSettings, v: string | undefined) => {
    if (v === undefined) return;
    if (v.trim()) next[k] = v.trim();
    else delete next[k];
  };
  merge("baseUrl", patch.baseUrl);
  merge("username", patch.username);
  merge("appPassword", patch.appPassword);
  merge("calendarUrl", patch.calendarUrl);
  merge("calendarName", patch.calendarName);
  await writeJson(NEXTCLOUD_SETTINGS, next);
  return next;
}

// ── Obsidian 連携設定 ───────────────────────────────────────────────
// vault の絶対パスと保存先サブフォルダ。資格情報ではないが端末内の情報なので
// .data のみに保存する（端末外には出さない）。
const OBSIDIAN_SETTINGS = "obsidian-settings.json";

export async function getObsidianSettings(): Promise<ObsidianSettings> {
  return readJson<ObsidianSettings>(OBSIDIAN_SETTINGS, {});
}

/**
 * Merge a patch into stored Obsidian settings. A blank string clears that field
 * (e.g. disconnect = { vaultPath: "" }); undefined leaves it untouched.
 */
export async function saveObsidianSettings(
  patch: ObsidianSettings,
): Promise<ObsidianSettings> {
  const cur = await getObsidianSettings();
  const next: ObsidianSettings = { ...cur };
  const merge = (k: keyof ObsidianSettings, v: string | undefined) => {
    if (v === undefined) return;
    if (v.trim()) next[k] = v.trim();
    else delete next[k];
  };
  merge("vaultPath", patch.vaultPath);
  merge("folder", patch.folder);
  await writeJson(OBSIDIAN_SETTINGS, next);
  return next;
}

// ── チーム共有ルール設定（集合的無意識 / docs/10 Phase 2・案A）────────────
// 共有 team-rules.json のパスだけをローカルに保存する。共有ファイル本体の読み書きは
// lib/integrations/team-rules.ts（.data 外の同期フォルダを触るため store には置かない）。
const TEAM_RULES_SETTINGS = "team-rules-settings.json";

export async function getTeamRulesSettings(): Promise<TeamRulesSettings> {
  return readJson<TeamRulesSettings>(TEAM_RULES_SETTINGS, {});
}

/**
 * Merge a patch into stored team-rules settings. A blank string clears the field
 * (disconnect = { filePath: "" }); undefined leaves it untouched.
 */
export async function saveTeamRulesSettings(
  patch: TeamRulesSettings,
): Promise<TeamRulesSettings> {
  const cur = await getTeamRulesSettings();
  const next: TeamRulesSettings = { ...cur };
  const merge = (k: keyof TeamRulesSettings, v: string | undefined) => {
    if (v === undefined) return;
    if (v.trim()) next[k] = v.trim();
    else delete next[k];
  };
  merge("filePath", patch.filePath);
  await writeJson(TEAM_RULES_SETTINGS, next);
  return next;
}

// ---------------------------------------------------------------------------
// AI 出力キャッシュ（閲覧補助）— メールごとに訳文・要約を保存し、開き直しても
// 消えないようにする。AIへ送るのは本文(PIIマスク済)だが、保存するのは生成結果のみ。
// ---------------------------------------------------------------------------
const AI_CACHE = "ai-cache.json";
const AI_CACHE_MAX = 500; // 直近N通ぶんだけ保持（肥大化防止）。

export async function getAiCache(id: string): Promise<AiCacheEntry> {
  const all = await readJson<Record<string, AiCacheEntry>>(AI_CACHE, {});
  return all[id] ?? {};
}

/** 訳文/要約をマージ保存。空文字/未指定のキーは触らない。 */
export async function saveAiCache(
  id: string,
  patch: AiCacheEntry,
  now = new Date(),
): Promise<AiCacheEntry> {
  const all = await readJson<Record<string, AiCacheEntry>>(AI_CACHE, {});
  const cur = all[id] ?? {};
  const next: AiCacheEntry = {
    translations: { ...(cur.translations ?? {}), ...(patch.translations ?? {}) },
    translationsQuote: {
      ...(cur.translationsQuote ?? {}),
      ...(patch.translationsQuote ?? {}),
    },
    summaries: { ...(cur.summaries ?? {}), ...(patch.summaries ?? {}) },
    updatedAt: now.toISOString(),
  };
  all[id] = next;
  // Cap: drop the oldest entries beyond the limit.
  const ids = Object.keys(all);
  if (ids.length > AI_CACHE_MAX) {
    ids.sort(
      (a, b) =>
        +new Date(all[b].updatedAt ?? 0) - +new Date(all[a].updatedAt ?? 0),
    );
    for (const old of ids.slice(AI_CACHE_MAX)) delete all[old];
  }
  await writeJson(AI_CACHE, all);
  return next;
}

/** 保存済みの1項目を削除（translation の1言語、または summary の1スコープ）。 */
export async function deleteAiCacheItem(
  id: string,
  kind: "translation" | "translationQuote" | "summary",
  key: string,
): Promise<AiCacheEntry> {
  const all = await readJson<Record<string, AiCacheEntry>>(AI_CACHE, {});
  const cur = all[id];
  if (!cur) return {};
  if (kind === "translation" && cur.translations) delete cur.translations[key];
  if (kind === "translationQuote" && cur.translationsQuote)
    delete cur.translationsQuote[key];
  if (kind === "summary" && cur.summaries)
    delete cur.summaries[key as "message" | "thread"];
  cur.updatedAt = new Date().toISOString();
  all[id] = cur;
  await writeJson(AI_CACHE, all);
  return cur;
}
