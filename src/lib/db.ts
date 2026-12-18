import { DatabaseSync } from "node:sqlite";
import { statSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { Email, EmailAddress, Importance, MailboxState } from "@/lib/types";

/**
 * Local SQLite cache of fetched emails (node:sqlite — no native deps).
 * This is the seed of the local-first source of truth (docs/03):
 *  - serves the unified inbox across accounts
 *  - keeps the UI usable when a provider is unreachable (offline fallback)
 *  - feeds the storage meter
 * Text only (no attachments) and pruned per account, so it stays small.
 */
// Desktop (Tauri) builds set ASANAGI_DATA_DIR to the OS app-data dir; dev/web
// fall back to ./.data (current behavior unchanged).
const DATA_DIR = process.env.ASANAGI_DATA_DIR || path.join(process.cwd(), ".data");
const DB_PATH = path.join(DATA_DIR, "asanagi.db");

/** Per-account retention: keep this many newest messages. */
export const RETENTION_PER_ACCOUNT = 5000;

// Keep the connection on globalThis, not a module-level binding: in dev, editing
// this file hot-reloads the module and would otherwise re-open a second
// connection against the live one (getDb re-init) → all DB routes 500 until a
// restart. globalThis survives module re-evaluation, so the connection (and its
// one-time migration) is reused across reloads.
const dbGlobal = globalThis as unknown as { __asanagiDb?: DatabaseSync };

function getDb(): DatabaseSync {
  if (dbGlobal.__asanagiDb) return dbGlobal.__asanagiDb;
  mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      account     TEXT NOT NULL,
      id          TEXT NOT NULL,
      thread_id   TEXT,
      from_name   TEXT,
      from_email  TEXT,
      to_json     TEXT,
      cc_json     TEXT,
      subject     TEXT,
      snippet     TEXT,
      body        TEXT,
      date        TEXT,
      read        INTEGER,
      state       TEXT,
      message_id  TEXT,
      fetched_at  TEXT,
      PRIMARY KEY (account, id)
    );
    CREATE INDEX IF NOT EXISTS idx_messages_acct_state_date
      ON messages (account, state, date DESC);
    CREATE TABLE IF NOT EXISTS judgments (
      account     TEXT NOT NULL,
      email_id    TEXT NOT NULL,
      subject     TEXT,
      from_name   TEXT,
      from_email  TEXT,
      importance  TEXT NOT NULL,
      reason      TEXT,
      source      TEXT,
      verdict     TEXT,
      created_at  TEXT,
      PRIMARY KEY (account, email_id)
    );
    CREATE TABLE IF NOT EXISTS ai_usage (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      kind          TEXT NOT NULL,
      model         TEXT,
      input_tokens  INTEGER,
      output_tokens INTEGER,
      created_at    TEXT
    );
  `);
  // Lightweight migration for pre-existing databases (node:sqlite has no
  // IF NOT EXISTS for columns — the duplicate-column error means "done").
  try {
    db.exec("ALTER TABLE messages ADD COLUMN starred INTEGER DEFAULT 0");
  } catch {
    /* column already exists */
  }
  try {
    db.exec("ALTER TABLE messages ADD COLUMN bcc_json TEXT");
  } catch {
    /* column already exists */
  }
  // 📎 indicator: a boolean is enough (attachment bytes are never cached).
  try {
    db.exec("ALTER TABLE messages ADD COLUMN has_attachment INTEGER DEFAULT 0");
  } catch {
    /* column already exists */
  }
  // Cache the rendered HTML so opening a mail is instant and works offline
  // (list writes strip html to stay lean → upsert preserves it via COALESCE).
  try {
    db.exec("ALTER TABLE messages ADD COLUMN html TEXT");
  } catch {
    /* column already exists */
  }
  // AIログ: 実際に送った中身（マスク後＝端末から出た形）と返答を残す。
  try {
    db.exec("ALTER TABLE ai_usage ADD COLUMN prompt TEXT");
  } catch {
    /* column already exists */
  }
  try {
    db.exec("ALTER TABLE ai_usage ADD COLUMN response TEXT");
  } catch {
    /* column already exists */
  }
  // マスキング監査: {masked:{TYPE:n},total,residual} の JSON。residual>0 =
  // 構造化PIIが素通りした疑い（マスク精度の観測用）。
  try {
    db.exec("ALTER TABLE ai_usage ADD COLUMN mask_audit TEXT");
  } catch {
    /* column already exists */
  }
  // One-time repair: older rows stored the ENTIRE References chain as thread_id
  // ("<root><parent>…" with only the outer <> stripped) because a packed-string
  // References header wasn't split (fixed in imap.ts firstReference). That gave
  // every reply a different threadId → one conversation shattered into many list
  // rows. Normalize to the first id (the true conversation root = everything
  // before the first '>', with any leading '<' trimmed). Idempotent: once
  // repaired no thread_id contains '>', so later runs match 0 rows.
  try {
    const res = db
      .prepare(
        `UPDATE messages
           SET thread_id = ltrim(substr(thread_id, 1, instr(thread_id, '>') - 1), '<')
         WHERE instr(thread_id, '>') > 0`,
      )
      .run();
    if (Number(res.changes) > 0) {
      console.warn(`[db] repaired ${res.changes} concatenated thread_id row(s)`);
    }
  } catch (err) {
    console.warn("[db] thread_id repair skipped:", err);
  }
  dbGlobal.__asanagiDb = db;
  return db;
}

function rowToEmail(r: Record<string, unknown>): Email {
  return {
    id: String(r.id),
    threadId: String(r.thread_id ?? r.id),
    from: { name: (r.from_name as string) || undefined, email: String(r.from_email ?? "") },
    to: JSON.parse(String(r.to_json ?? "[]")) as EmailAddress[],
    cc: JSON.parse(String(r.cc_json ?? "[]")) as EmailAddress[],
    bcc: JSON.parse(String(r.bcc_json ?? "[]")) as EmailAddress[],
    subject: String(r.subject ?? ""),
    snippet: String(r.snippet ?? ""),
    body: String(r.body ?? ""),
    html: (r.html as string) || undefined,
    date: String(r.date ?? ""),
    read: Boolean(r.read),
    starred: Boolean(r.starred),
    state: String(r.state) as MailboxState,
    messageId: (r.message_id as string) || undefined,
    account: String(r.account),
    hasAttachment: Boolean(r.has_attachment),
  };
}

/** Insert or refresh a batch of fetched emails, then prune old rows. */
/**
 * 同一メールが複数行で残るのを「読み取り時に」1通へ畳む（非破壊＝行は消さない）。
 * IMAP（特に Exchange/Outlook）は UID が別エポックで振り直されたり、同じメールが
 * 複数フォルダ（INBOX と Archive）に在ると、PRIMARY KEY(account,id) の別 id として
 * 重複行が溜まる（同一 message_id・別 id）。一覧やスレッド展開で「1通が2〜4通に
 * 見える」ユーザー報告の実体がこれ。(account, message_id) 単位に畳んで表示する。
 * message_id が空の行は安全に同一判定できないので常に残す。入力の並び順は保つ。
 */
const STATE_RANK: Record<string, number> = {
  inbox: 0,
  sent: 1,
  archived: 2,
  spam: 3,
  trashed: 4,
};
function preferEmail(a: Email, b: Email): Email {
  // 残す1通の選好: 生きているフォルダ(inbox>sent>archived…) → スター付き → 既読
  // （確定情報が乗っている）→ id 安定。どれも同点なら決定的に a。
  const ra = STATE_RANK[a.state] ?? 9;
  const rb = STATE_RANK[b.state] ?? 9;
  if (ra !== rb) return ra < rb ? a : b;
  if (!!a.starred !== !!b.starred) return a.starred ? a : b;
  if (!!a.read !== !!b.read) return a.read ? a : b;
  return a.id <= b.id ? a : b;
}
export function dedupeByMessageId(emails: Email[]): Email[] {
  const winner = new Map<string, Email>();
  for (const e of emails) {
    if (!e.messageId) continue;
    const key = `${e.account ?? ""}\n${e.messageId}`;
    const prev = winner.get(key);
    winner.set(key, prev ? preferEmail(prev, e) : e);
  }
  return emails.filter((e) => {
    if (!e.messageId) return true;
    return winner.get(`${e.account ?? ""}\n${e.messageId}`) === e;
  });
}

export function upsertEmails(account: string, emails: Email[]): void {
  if (!emails.length) return;
  const d = getDb();
  // ON CONFLICT (not INSERT OR REPLACE) so a lean list write — which carries no
  // html — preserves any html cached earlier by a reader open (COALESCE keeps
  // the old value when the incoming one is null).
  const stmt = d.prepare(`
    INSERT INTO messages
      (account, id, thread_id, from_name, from_email, to_json, cc_json, bcc_json,
       subject, snippet, body, date, read, starred, state, message_id, fetched_at,
       has_attachment, html)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account, id) DO UPDATE SET
      thread_id=excluded.thread_id, from_name=excluded.from_name,
      from_email=excluded.from_email, to_json=excluded.to_json, cc_json=excluded.cc_json,
      bcc_json=excluded.bcc_json, subject=excluded.subject, snippet=excluded.snippet,
      body=excluded.body, date=excluded.date, read=excluded.read, starred=excluded.starred,
      state=excluded.state, message_id=excluded.message_id, fetched_at=excluded.fetched_at,
      has_attachment=excluded.has_attachment,
      html=COALESCE(excluded.html, messages.html)
  `);
  const now = new Date().toISOString();
  d.exec("BEGIN");
  try {
    for (const e of emails) {
      const hasAtt = e.hasAttachment ?? (e.attachments?.length ?? 0) > 0;
      stmt.run(
        account,
        e.id,
        e.threadId,
        e.from.name ?? null,
        e.from.email,
        JSON.stringify(e.to ?? []),
        JSON.stringify(e.cc ?? []),
        JSON.stringify(e.bcc ?? []),
        e.subject,
        e.snippet,
        e.body,
        e.date,
        e.read ? 1 : 0,
        e.starred ? 1 : 0,
        e.state,
        e.messageId ?? null,
        now,
        hasAtt ? 1 : 0,
        e.html ?? null,
      );
    }
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
  prune(account);
}

/** Drop the oldest rows beyond the per-account retention cap. */
export function prune(account: string, keep = RETENTION_PER_ACCOUNT): void {
  const d = getDb();
  // Self-heal: purge malformed rows from a phantom/partial fetch (id ending in
  // ":undefined"/":null" — empty from/subject) that would flash in the inbox.
  // Surface it (don't swallow): a repeating count points at an upstream bug.
  const purged = d
    .prepare(`DELETE FROM messages WHERE account = ? AND (id LIKE '%:undefined' OR id LIKE '%:null')`)
    .run(account);
  const purgedCount = Number(purged.changes);
  if (purgedCount > 0) {
    console.warn(
      `[db] purged ${purgedCount} malformed cached row(s) for "${account}" (id ":undefined"/":null" — phantom/partial fetch)`,
    );
  }
  d.prepare(
    `DELETE FROM messages WHERE account = ? AND id NOT IN (
         SELECT id FROM messages WHERE account = ? ORDER BY date DESC LIMIT ?
       )`,
  ).run(account, account, keep);
}

/** List cached emails for the given accounts and mailbox state, newest first. */
export function cachedList(accounts: string[], state: MailboxState, limit = 100): Email[] {
  if (!accounts.length) return [];
  const marks = accounts.map(() => "?").join(",");
  const rows = getDb()
    .prepare(
      `SELECT * FROM messages WHERE account IN (${marks}) AND state = ?
       ORDER BY date DESC LIMIT ?`,
    )
    .all(...accounts, state, limit) as Record<string, unknown>[];
  return rows.map(rowToEmail);
}

/** Of the given provider ids, which are already cached for this account. Used
 *  by the inbox backfill to fetch only the missing ones. */
export function existingIds(account: string, ids: string[]): Set<string> {
  if (!ids.length) return new Set();
  const out = new Set<string>();
  const db = getDb();
  // Chunk to stay well under SQLite's parameter limit.
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const marks = chunk.map(() => "?").join(",");
    const rows = db
      .prepare(`SELECT id FROM messages WHERE account = ? AND id IN (${marks})`)
      .all(account, ...chunk) as Record<string, unknown>[];
    for (const r of rows) out.add(String(r.id));
  }
  return out;
}

export function cachedGet(account: string, id: string): Email | null {
  const row = getDb()
    .prepare("SELECT * FROM messages WHERE account = ? AND id = ?")
    .get(account, id) as Record<string, unknown> | undefined;
  return row ? rowToEmail(row) : null;
}

/**
 * Which of these conversations contain a message we sent (返信済み判定).
 * Works retroactively: any cached own message in the thread counts.
 */
export function repliedThreadIds(account: string, threadIds: string[]): Set<string> {
  const ids = [...new Set(threadIds)].filter(Boolean);
  if (!ids.length) return new Set();
  const marks = ids.map(() => "?").join(",");
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT thread_id FROM messages
       WHERE account = ? AND state = 'sent' AND thread_id IN (${marks})`,
    )
    .all(account, ...ids) as { thread_id: string }[];
  return new Set(rows.map((r) => String(r.thread_id)));
}

/**
 * Total cached messages per conversation (spans folders, so it matches what the
 * inline thread expansion shows — own sent replies included). Batched/chunked.
 * Used to label the list's conversation badge with the true conversation size.
 */
export function threadCounts(account: string, threadIds: string[]): Map<string, number> {
  const ids = [...new Set(threadIds)].filter(Boolean);
  const out = new Map<string, number>();
  if (!ids.length) return out;
  const db = getDb();
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const marks = chunk.map(() => "?").join(",");
    const rows = db
      .prepare(
        // 重複行（同一 message_id・別UID/複数フォルダ）で会話バッジが水増しされるのを防ぐ。
        // distinct な message_id ＋ message_id 空の行は各1として数える（dedupeByMessageId と同義）。
        `SELECT thread_id,
            COUNT(DISTINCT CASE WHEN message_id IS NOT NULL AND message_id <> ''
                                THEN message_id END)
            + SUM(CASE WHEN message_id IS NULL OR message_id = '' THEN 1 ELSE 0 END) AS n
         FROM messages
         WHERE account = ? AND thread_id IN (${marks}) GROUP BY thread_id`,
      )
      .all(account, ...chunk) as { thread_id: string; n: number }[];
    for (const r of rows) out.set(String(r.thread_id), Number(r.n));
  }
  return out;
}

/** Conversation from the local cache (spans folders), oldest first. */
export function cachedThread(account: string, threadId: string): Email[] {
  const rows = getDb()
    .prepare(
      // 生の上限は余裕を持たせ（重複行で埋まるため）、畳んだ後に上限へ切る。
      // LIMIT を dedup 前に効かせると、重複だらけのスレッドで生50行が数通に畳まれ、
      // 会話バッジ(threadCounts=distinct)と表示数がズレる（＝この修正で判明した実バグ）。
      "SELECT * FROM messages WHERE account = ? AND thread_id = ? ORDER BY date ASC LIMIT 1000",
    )
    .all(account, threadId) as Record<string, unknown>[];
  // 同一 message_id の重複行（別UID / 複数フォルダ）を1通に畳んでから返す。
  // IMAP では provider.thread が無く常にここを通るので、スレッド展開の
  // 「同じメールが3通」はここで解消される。
  // Drop an optimistic `pending:` sent row when its real server copy is already
  // in this thread (different Message-ID when the SMTP server rewrites it), so
  // the conversation doesn't show a just-sent mail twice. dropReconciledPending
  // keeps any pending whose real copy hasn't synced yet.
  const all = dropReconciledPending(dedupeByMessageId(rows.map(rowToEmail)));
  // 上限超のときは「最新側」を残す（slice(0,N)＝古い50件を残して新着を捨てると、
  // 直近の最重要メールが会話から消える実バグになっていた。メールの会話では最新こそ
  // 要るので newest を残す）。通常の会話は上限内なので全件そのまま。
  return all.length > THREAD_CACHE_CAP ? all.slice(-THREAD_CACHE_CAP) : all;
}

/** Cap on messages returned for one cached conversation. Large so normal threads
 *  return whole; when exceeded we keep the NEWEST (slice(-cap)), never the oldest. */
const THREAD_CACHE_CAP = 300;

/** Keep the cache in sync with provider-side mutations (read/move). */
export function updateCached(
  account: string,
  id: string,
  patch: { state?: MailboxState; read?: boolean; starred?: boolean },
): void {
  if (patch.state !== undefined) {
    getDb()
      .prepare("UPDATE messages SET state = ? WHERE account = ? AND id = ?")
      .run(patch.state, account, id);
  }
  if (patch.read !== undefined) {
    getDb()
      .prepare("UPDATE messages SET read = ? WHERE account = ? AND id = ?")
      .run(patch.read ? 1 : 0, account, id);
  }
  if (patch.starred !== undefined) {
    getDb()
      .prepare("UPDATE messages SET starred = ? WHERE account = ? AND id = ?")
      .run(patch.starred ? 1 : 0, account, id);
  }
}

/**
 * Starred mail across folders (trash excluded), newest first. Served from
 * the cache: star state refreshes with every live list fetch, so coverage is
 * the cached window (recent mail), not the provider's full history.
 */
export function cachedStarred(accounts: string[], limit = 100): Email[] {
  if (!accounts.length) return [];
  const marks = accounts.map(() => "?").join(",");
  const rows = getDb()
    .prepare(
      `SELECT * FROM messages
       WHERE account IN (${marks}) AND starred = 1 AND state != 'trashed'
       ORDER BY date DESC LIMIT ?`,
    )
    .all(...accounts, limit) as Record<string, unknown>[];
  return rows.map(rowToEmail);
}

export function removeCached(account: string, id: string): void {
  getDb().prepare("DELETE FROM messages WHERE account = ? AND id = ?").run(account, id);
}

/** Normalize a to_json recipients blob to a stable, order-independent key:
 *  lowercased addresses, sorted, comma-joined. Used to match an optimistic
 *  `pending:` sent row against its real server copy when message_id can't. */
function recipientKey(toJson: string | null): string {
  try {
    const arr = JSON.parse(toJson || "[]") as { email?: string }[];
    return arr
      .map((a) => (a.email || "").trim().toLowerCase())
      .filter(Boolean)
      .sort()
      .join(",");
  } catch {
    return "";
  }
}

/** Window (ms) within which an optimistic `pending:` row and the real server
 *  copy of the SAME send are considered the same mail. The optimistic row is
 *  written right after SMTP returns; the server copy's Date header is the send
 *  time — a few seconds apart. 10 min is a generous, safe margin. */
const PENDING_MATCH_WINDOW_MS = 10 * 60_000;

/** Drop optimistic `pending:` sent rows once the real server copy has arrived,
 *  so 送信済み doesn't show the just-sent mail twice.
 *
 *  Matches by message_id first. But some SMTP servers (e.g. lolipop) REWRITE the
 *  Message-ID on send, so the server copy's message_id never equals the optimistic
 *  one and the phantom lingered forever (we found 100+ orphaned `pending:` rows).
 *  So also drop a pending row when a real (non-`pending:`) sent copy exists for the
 *  same recipients + subject within a short time window. Only `pending:` rows are
 *  ever deleted — a genuinely unsynced send (no real copy yet) is kept, so no sent
 *  record is ever lost; a user's intentional duplicate (two real copies) is kept
 *  too, since we never delete a real server row. */
export function prunePendingSent(account: string): void {
  const db = getDb();
  const pend = db
    .prepare(
      "SELECT id, message_id, subject, to_json, date FROM messages WHERE account = ? AND state = 'sent' AND id LIKE 'pending:%'",
    )
    .all(account) as {
    id: string;
    message_id: string | null;
    subject: string | null;
    to_json: string | null;
    date: string | null;
  }[];
  if (!pend.length) return;
  const real = db
    .prepare(
      "SELECT message_id, subject, to_json, date FROM messages WHERE account = ? AND state = 'sent' AND id NOT LIKE 'pending:%'",
    )
    .all(account) as {
    message_id: string | null;
    subject: string | null;
    to_json: string | null;
    date: string | null;
  }[];
  if (!real.length) return;

  const realMsgIds = new Set(real.map((r) => r.message_id).filter(Boolean));
  // Index real copies by (recipients \u0000 subject) → send timestamps.
  const realSig = new Map<string, number[]>();
  for (const r of real) {
    const t = r.date ? Date.parse(r.date) : NaN;
    if (Number.isNaN(t)) continue;
    const key = recipientKey(r.to_json) + "\u0000" + (r.subject || "");
    const list = realSig.get(key);
    if (list) list.push(t);
    else realSig.set(key, [t]);
  }

  const victims: string[] = [];
  for (const p of pend) {
    if (p.message_id && realMsgIds.has(p.message_id)) {
      victims.push(p.id); // fast path: a real copy carries the same message_id
      continue;
    }
    const pt = p.date ? Date.parse(p.date) : NaN;
    if (Number.isNaN(pt)) continue;
    const key = recipientKey(p.to_json) + "\u0000" + (p.subject || "");
    const times = realSig.get(key);
    if (times?.some((t) => Math.abs(t - pt) <= PENDING_MATCH_WINDOW_MS)) {
      victims.push(p.id); // server rewrote message_id, but same recipients+subject+time
    }
  }
  if (!victims.length) return;
  const placeholders = victims.map(() => "?").join(",");
  db.prepare(
    `DELETE FROM messages WHERE account = ? AND id IN (${placeholders})`,
  ).run(account, ...victims);
}

/** `recipientKey` for already-parsed Email addresses (prunePendingSent works on
 *  raw to_json; the conversation reader works on Email objects). */
function recipientKeyAddrs(to: EmailAddress[]): string {
  return to
    .map((a) => (a.email || "").trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join(",");
}

/** View-level twin of prunePendingSent, for the conversation reader. An IMAP
 *  send writes an optimistic `pending:` sent row immediately; the real server
 *  copy syncs in seconds later with a DIFFERENT Message-ID (lolipop rewrites it),
 *  so dedupeByMessageId can't merge them. prunePendingSent (which DELETEs the
 *  phantom) only runs on the Sent-mailbox fetch, so cachedThread would show the
 *  just-sent mail twice until then — exactly the "2通送ったように見える" report.
 *  Here we drop the `pending:` row from the returned thread (no DELETE) whenever
 *  its real server copy is already in the same thread: match by Message-ID, else
 *  recipients+subject within PENDING_MATCH_WINDOW_MS. Only pending rows are ever
 *  dropped, and only when a real copy exists — an unsynced send is always kept,
 *  so no sent mail is ever hidden. */
function dropReconciledPending(emails: Email[]): Email[] {
  const real = emails.filter(
    (e) => e.state === "sent" && !e.id.startsWith("pending:"),
  );
  if (!real.length) return emails;
  const realMsgIds = new Set(
    real.map((e) => e.messageId).filter(Boolean) as string[],
  );
  const realSig = new Map<string, number[]>();
  for (const r of real) {
    const t = Date.parse(r.date);
    if (Number.isNaN(t)) continue;
    const key = recipientKeyAddrs(r.to) + "\u0000" + (r.subject || "");
    const list = realSig.get(key);
    if (list) list.push(t);
    else realSig.set(key, [t]);
  }
  return emails.filter((e) => {
    if (e.state !== "sent" || !e.id.startsWith("pending:")) return true;
    if (e.messageId && realMsgIds.has(e.messageId)) return false;
    const pt = Date.parse(e.date);
    if (Number.isNaN(pt)) return true; // unknown time → keep (never lose a send)
    const times = realSig.get(recipientKeyAddrs(e.to) + "\u0000" + (e.subject || ""));
    return !times?.some((t) => Math.abs(t - pt) <= PENDING_MATCH_WINDOW_MS);
  });
}

/**
 * Full-text-ish search over the cache: subject, body, sender AND recipients
 * (To/Cc) — across accounts and folders. Case-insensitive substring match per
 * keyword (space-separated = AND, each keyword may hit any field). Recipients
 * are matched against the stored JSON, so a person's name/address hits whether
 * they sent the mail or merely received it. LIKE scan is millisecond-class at
 * our retention cap (≤5k rows/account); swap to FTS5+trigram when volume grows.
 */
/** Common function words that shouldn't drive a match on their own. A pasted
 *  sentence full of "the/on/to" was matching everything (AND over the first few
 *  words, all of them common). Dropped from the fallback term match. */
const SEARCH_STOP = new Set([
  "the", "a", "an", "of", "to", "in", "on", "at", "by", "for", "and", "or", "is",
  "are", "be", "with", "from", "this", "that", "it", "as", "was", "were", "will",
  "your", "you", "please", "we", "our",
]);

const SEARCH_FIELDS = ["subject", "body", "from_name", "from_email", "to_json", "cc_json"];

/**
 * Cache search. Phrase-first: the whole query as a contiguous substring (what
 * pasting a sentence expects — precise, no matching on scattered "the"/"on").
 * Only when the phrase hits nothing do we fall back to an AND over the
 * meaningful terms (1-char and stopwords dropped so distinctive words drive it).
 */
export function searchCached(query: string, limit = 50): Email[] {
  const q = query.trim();
  if (!q) return [];
  const db = getDb();
  const esc = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
  const orClause = SEARCH_FIELDS.map((f) => `${f} LIKE ? ESCAPE '\\'`).join(" OR ");

  // 1) Phrase match — the entire query as one substring.
  const phraseLike = `%${esc(q)}%`;
  const phrase = db
    .prepare(`SELECT * FROM messages WHERE (${orClause}) ORDER BY date DESC LIMIT ?`)
    .all(...SEARCH_FIELDS.map(() => phraseLike), limit) as Record<string, unknown>[];
  // Drop optimistic `pending:` sent rows whose real server copy is also in the
  // results (same send, different Message-ID). prunePendingSent only DELETEs on
  // the Sent-mailbox fetch, so orphaned pending rows linger and would otherwise
  // show the just-sent mail twice in search too (会話リーダーと同じ対策・#563 続き)。
  if (phrase.length) return dropReconciledPending(phrase.map(rowToEmail));

  // 2) Fallback — every meaningful term must appear (AND).
  const terms = q
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !SEARCH_STOP.has(t.toLowerCase()))
    .slice(0, 6);
  if (!terms.length) return [];
  const clause = terms.map(() => `(${orClause})`).join(" AND ");
  const params = terms.flatMap((t) => {
    const like = `%${esc(t)}%`;
    return SEARCH_FIELDS.map(() => like);
  });
  const rows = db
    .prepare(`SELECT * FROM messages WHERE ${clause} ORDER BY date DESC LIMIT ?`)
    .all(...params, limit) as Record<string, unknown>[];
  return dropReconciledPending(rows.map(rowToEmail));
}

// ---------------------------------------------------------------------------
// Contacts — auto-derived from cached mail, zero manual entry (mini-CRM seed)
// ---------------------------------------------------------------------------

export interface ContactInfo {
  email: string;
  name?: string;
  /** Messages received from them. */
  received: number;
  /** Messages we sent to them. */
  sent: number;
  lastDate: string;
  /** One of the user's own addresses (セルフメール＝メモ運用も多いため表示する). */
  self?: boolean;
}

/**
 * Address book derived from the cache: senders of received mail plus
 * recipients (To and Cc) of our sent mail, ranked by recency. Own addresses
 * are included (flagged `self`) — self-mail is a common memo workflow, so
 * the timeline must be reachable. Counts for self = self-addressed mail only.
 */
export function contactsList(selfEmails: string[], limit = 500): ContactInfo[] {
  const d = getDb();
  const map = new Map<string, ContactInfo>();
  const self = new Set(selfEmails.map((s) => s.toLowerCase()));

  const fromRows = d
    .prepare(
      `SELECT LOWER(from_email) AS email, MAX(from_name) AS name,
              COUNT(*) AS count, MAX(date) AS last
       FROM messages WHERE state != 'sent' GROUP BY LOWER(from_email)`,
    )
    .all() as { email: string; name: string | null; count: number; last: string }[];
  for (const r of fromRows) {
    if (!r.email) continue;
    map.set(r.email, {
      email: r.email,
      name: r.name ?? undefined,
      received: Number(r.count),
      sent: 0,
      lastDate: r.last,
      self: self.has(r.email) || undefined,
    });
  }

  // To AND Cc of our sent mail — people we only ever Cc'd were previously
  // invisible here (取りこぼし).
  for (const column of ["to_json", "cc_json", "bcc_json"]) {
    const sentRows = d
      .prepare(
        `SELECT LOWER(json_extract(j.value, '$.email')) AS email,
                json_extract(j.value, '$.name') AS name,
                COUNT(*) AS count, MAX(m.date) AS last
         FROM messages m, json_each(m.${column}) j
         WHERE m.state = 'sent' GROUP BY LOWER(json_extract(j.value, '$.email'))`,
      )
      .all() as { email: string | null; name: string | null; count: number; last: string }[];
    for (const r of sentRows) {
      if (!r.email) continue;
      const cur = map.get(r.email);
      if (cur) {
        cur.sent += Number(r.count);
        cur.name = cur.name ?? r.name ?? undefined;
        if (r.last > cur.lastDate) cur.lastDate = r.last;
      } else {
        map.set(r.email, {
          email: r.email,
          name: r.name ?? undefined,
          received: 0,
          sent: Number(r.count),
          lastDate: r.last,
          self: self.has(r.email) || undefined,
        });
      }
    }
  }

  return [...map.values()]
    .sort((a, b) => (a.lastDate < b.lastDate ? 1 : -1))
    .slice(0, limit);
}

/** Every cached message exchanged with a person, oldest first. */
export function contactTimeline(email: string, limit = 200): Email[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM messages
       WHERE LOWER(from_email) = LOWER(?)
          OR EXISTS (
            SELECT 1 FROM json_each(messages.to_json) j
            WHERE LOWER(json_extract(j.value, '$.email')) = LOWER(?)
          )
          OR EXISTS (
            SELECT 1 FROM json_each(messages.cc_json) j
            WHERE LOWER(json_extract(j.value, '$.email')) = LOWER(?)
          )
       ORDER BY date ASC LIMIT ?`,
    )
    .all(email, email, email, limit) as Record<string, unknown>[];
  return rows.map(rowToEmail);
}

/**
 * 会社（ドメイン）単位の全履歴: 同じ @domain の誰か（from / to / cc）が絡む
 * メールを時系列で。同じ要件で担当が複数に分かれても1画面で辿れる（相手軸の集約）。
 */
export function contactTimelineByDomain(domain: string, limit = 400): Email[] {
  const like = `%@${domain.toLowerCase()}`;
  const rows = getDb()
    .prepare(
      `SELECT * FROM messages
       WHERE LOWER(from_email) LIKE ?
          OR EXISTS (
            SELECT 1 FROM json_each(messages.to_json) j
            WHERE LOWER(json_extract(j.value, '$.email')) LIKE ?
          )
          OR EXISTS (
            SELECT 1 FROM json_each(messages.cc_json) j
            WHERE LOWER(json_extract(j.value, '$.email')) LIKE ?
          )
       ORDER BY date ASC LIMIT ?`,
    )
    .all(like, like, like, limit) as Record<string, unknown>[];
  return rows.map(rowToEmail);
}

// ---------------------------------------------------------------------------
// Judgment log — every AI/heuristic importance call, plus the user's verdict.
// This is the supervised-learning seed (docs/02): corrections feed the live
// signal store immediately and accumulate as a training set for the future
// local classifier.
// ---------------------------------------------------------------------------

export interface Judgment {
  account: string;
  emailId: string;
  subject: string;
  fromName?: string;
  fromEmail: string;
  importance: Importance;
  reason?: string;
  /** What produced the judgment: ai | heuristic | learned. */
  source: string;
  /** The user's correction/confirmation; null = not reviewed yet. */
  verdict: Importance | null;
  createdAt: string;
}


/** Record (or refresh) the latest judgment for an email. */
export function logJudgment(j: Omit<Judgment, "verdict" | "createdAt">): void {
  getDb()
    .prepare(
      `INSERT INTO judgments
         (account, email_id, subject, from_name, from_email, importance, reason, source, verdict, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(account, email_id) DO UPDATE SET
         importance = excluded.importance,
         reason = excluded.reason,
         source = excluded.source,
         created_at = excluded.created_at`,
    )
    .run(
      j.account,
      j.emailId,
      j.subject,
      j.fromName ?? null,
      j.fromEmail,
      j.importance,
      j.reason ?? null,
      j.source,
      new Date().toISOString(),
    );
}

export function listJudgments(limit = 100): Judgment[] {
  const rows = getDb()
    .prepare("SELECT * FROM judgments ORDER BY created_at DESC LIMIT ?")
    .all(limit) as Record<string, unknown>[];
  return rows.map((r) => ({
    account: String(r.account),
    emailId: String(r.email_id),
    subject: String(r.subject ?? ""),
    fromName: (r.from_name as string) || undefined,
    fromEmail: String(r.from_email ?? ""),
    importance: String(r.importance) as Importance,
    reason: (r.reason as string) || undefined,
    source: String(r.source ?? ""),
    verdict: (r.verdict as Importance | null) ?? null,
    createdAt: String(r.created_at ?? ""),
  }));
}

export function setJudgmentVerdict(
  account: string,
  emailId: string,
  verdict: Importance,
): void {
  getDb()
    .prepare("UPDATE judgments SET verdict = ? WHERE account = ? AND email_id = ?")
    .run(verdict, account, emailId);
}

/** Accuracy snapshot: how often the user agreed with the judgment. */
export function judgmentStats(): { total: number; reviewed: number; agreed: number } {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN verdict IS NOT NULL THEN 1 ELSE 0 END) AS reviewed,
              SUM(CASE WHEN verdict = importance THEN 1 ELSE 0 END) AS agreed
       FROM judgments`,
    )
    .get() as { total: number; reviewed: number | null; agreed: number | null };
  return {
    total: Number(row.total),
    reviewed: Number(row.reviewed ?? 0),
    agreed: Number(row.agreed ?? 0),
  };
}

export interface StorageStats {
  /** Actual size of the SQLite database files on disk (db + wal). */
  fileBytes: number;
  totalMessages: number;
  perAccount: { account: string; count: number; bytes: number }[];
}

/** Storage usage for the Gmail-style meter in the sidebar. */
export function storageStats(): StorageStats {
  getDb(); // ensure files exist
  let fileBytes = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fileBytes += statSync(DB_PATH + suffix).size;
    } catch {
      /* file may not exist yet */
    }
  }
  const rows = getDb()
    .prepare(
      `SELECT account, COUNT(*) AS count,
              SUM(LENGTH(body) + LENGTH(subject) + LENGTH(snippet)) AS bytes
       FROM messages GROUP BY account ORDER BY count DESC`,
    )
    .all() as { account: string; count: number; bytes: number | null }[];
  return {
    fileBytes,
    totalMessages: rows.reduce((n, r) => n + Number(r.count), 0),
    perAccount: rows.map((r) => ({
      account: r.account,
      count: Number(r.count),
      bytes: Number(r.bytes ?? 0),
    })),
  };
}

// ---------------------------------------------------------------------------
// AI usage log — input/output tokens per call, all local (cost transparency)
// ---------------------------------------------------------------------------

export interface AiUsageStats {
  /** All-time totals. */
  total: { calls: number; inputTokens: number; outputTokens: number };
  /** Last 30 days. */
  recent: { calls: number; inputTokens: number; outputTokens: number };
  /** Breakdown by model (all-time), heaviest first. */
  byModel: { model: string; calls: number; inputTokens: number; outputTokens: number }[];
  /** Breakdown by feature (all-time): reply / suggest / classify. */
  byKind: { kind: string; calls: number; inputTokens: number; outputTokens: number }[];
  /** Per feature × model (all-time) — lets the USD estimate be split by kind. */
  byKindModel: {
    kind: string;
    model: string;
    calls: number;
    inputTokens: number;
    outputTokens: number;
  }[];
  /** Per day (YYYY-MM-DD, UTC) × model, last 30 days — for the daily cost chart
   *  (pricing is per model, so daily USD must be summed per model). */
  byDayModel: {
    day: string;
    model: string;
    calls: number;
    inputTokens: number;
    outputTokens: number;
  }[];
}

/** A single logged AI call (audit log — see AIログ view). */
export interface AiLogEntry {
  id: number;
  kind: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  createdAt: string;
  /** What actually left the device (PII-masked prompt) and the reply. */
  prompt: string | null;
  response: string | null;
  /** Masking audit JSON: {masked:{TYPE:n},total,residual}. residual>0 = leak. */
  maskAudit: string | null;
}

/** Keep the audit log bounded — newest N rows only. */
const AI_LOG_MAX = 2000;
/** Cap stored content so a huge sweep prompt can't bloat the DB. */
const AI_LOG_CONTENT_CAP = 20000;

/** Record one AI call. Never throws — logging must not break the feature. */
export function logAiUsage(
  kind: string,
  model: string,
  inputTokens?: number,
  outputTokens?: number,
  content?: { prompt?: string; response?: string; maskAudit?: string },
): void {
  try {
    const clip = (s?: string) =>
      s == null ? null : s.length > AI_LOG_CONTENT_CAP ? s.slice(0, AI_LOG_CONTENT_CAP) + "…(以下略)" : s;
    const db = getDb();
    db.prepare(
      `INSERT INTO ai_usage (kind, model, input_tokens, output_tokens, created_at, prompt, response, mask_audit)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      kind,
      model,
      inputTokens ?? null,
      outputTokens ?? null,
      new Date().toISOString(),
      clip(content?.prompt),
      clip(content?.response),
      content?.maskAudit ?? null,
    );
    // Prune anything older than the newest AI_LOG_MAX rows.
    db.prepare(
      `DELETE FROM ai_usage WHERE id NOT IN (
         SELECT id FROM ai_usage ORDER BY id DESC LIMIT ?
       )`,
    ).run(AI_LOG_MAX);
  } catch {
    /* best-effort */
  }
}

/** Recent AI calls, newest first (audit log). */
export function aiLogEntries(limit = 100): AiLogEntry[] {
  try {
    const rows = getDb()
      .prepare(
        `SELECT id, kind, model, input_tokens, output_tokens, created_at, prompt, response, mask_audit
         FROM ai_usage ORDER BY id DESC LIMIT ?`,
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      kind: String(r.kind ?? ""),
      model: String(r.model ?? ""),
      inputTokens: r.input_tokens == null ? null : Number(r.input_tokens),
      outputTokens: r.output_tokens == null ? null : Number(r.output_tokens),
      createdAt: String(r.created_at ?? ""),
      prompt: r.prompt == null ? null : String(r.prompt),
      response: r.response == null ? null : String(r.response),
      maskAudit: r.mask_audit == null ? null : String(r.mask_audit),
    }));
  } catch {
    return [];
  }
}

export function aiUsageStats(): AiUsageStats {
  const d = getDb();
  const sums = (where: string, params: string[] = []) =>
    d
      .prepare(
        `SELECT COUNT(*) AS calls,
                COALESCE(SUM(input_tokens), 0) AS input,
                COALESCE(SUM(output_tokens), 0) AS output
         FROM ai_usage ${where}`,
      )
      .get(...params) as { calls: number; input: number; output: number };

  const since = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
  const total = sums("");
  const recent = sums("WHERE created_at >= ?", [since]);

  const group = (col: "model" | "kind") =>
    (
      d
        .prepare(
          `SELECT ${col} AS k, COUNT(*) AS calls,
                  COALESCE(SUM(input_tokens), 0) AS input,
                  COALESCE(SUM(output_tokens), 0) AS output
           FROM ai_usage GROUP BY ${col} ORDER BY input + output DESC`,
        )
        .all() as { k: string | null; calls: number; input: number; output: number }[]
    ).map((r) => ({
      calls: Number(r.calls),
      inputTokens: Number(r.input),
      outputTokens: Number(r.output),
      ...(col === "model" ? { model: r.k ?? "(不明)" } : { kind: r.k ?? "(不明)" }),
    }));

  const byKindModel = (
    d
      .prepare(
        `SELECT kind, model, COUNT(*) AS calls,
                COALESCE(SUM(input_tokens), 0) AS input,
                COALESCE(SUM(output_tokens), 0) AS output
         FROM ai_usage GROUP BY kind, model ORDER BY input + output DESC`,
      )
      .all() as { kind: string | null; model: string | null; calls: number; input: number; output: number }[]
  ).map((r) => ({
    kind: r.kind ?? "(不明)",
    model: r.model ?? "(不明)",
    calls: Number(r.calls),
    inputTokens: Number(r.input),
    outputTokens: Number(r.output),
  }));

  const byDayModel = (
    d
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day, model, COUNT(*) AS calls,
                COALESCE(SUM(input_tokens), 0) AS input,
                COALESCE(SUM(output_tokens), 0) AS output
         FROM ai_usage WHERE created_at >= ?
         GROUP BY day, model ORDER BY day ASC`,
      )
      .all(since) as { day: string; model: string | null; calls: number; input: number; output: number }[]
  ).map((r) => ({
    day: String(r.day),
    model: r.model ?? "(不明)",
    calls: Number(r.calls),
    inputTokens: Number(r.input),
    outputTokens: Number(r.output),
  }));

  return {
    total: { calls: Number(total.calls), inputTokens: Number(total.input), outputTokens: Number(total.output) },
    recent: { calls: Number(recent.calls), inputTokens: Number(recent.input), outputTokens: Number(recent.output) },
    byModel: group("model") as AiUsageStats["byModel"],
    byKind: group("kind") as AiUsageStats["byKind"],
    byKindModel,
    byDayModel,
  };
}
