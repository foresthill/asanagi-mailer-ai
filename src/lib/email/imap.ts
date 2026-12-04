import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer";
import { simpleParser } from "mailparser";
import type { Attachment, Email, EmailAddress, MailboxState, OutgoingMessage } from "@/lib/types";
import type { EmailProvider } from "./provider";
import { decodeEntities, repairMojibake } from "./encoding";
import { detectJoinUrl, parseIcs } from "./ics";
import { recordLog, errMsg } from "@/lib/logbuf";

/**
 * Generic IMAP (read) + SMTP (send) adapter. Credentials come from the
 * in-app connect settings (stored locally in .data) or env vars — resolved
 * by the provider factory (lib/email/index.ts):
 *   IMAP_HOST, IMAP_PORT, IMAP_USER, IMAP_PASSWORD
 *   SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD  (defaults to IMAP creds)
 *
 * Folder mapping: inbox=INBOX, archived=Archive, trashed=Trash — override
 * via archiveFolder/trashFolder when your server uses other names.
 */
export interface ImapCreds {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  archiveFolder: string;
  trashFolder: string;
  junkFolder: string;
  sentFolder: string;
  smtp: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    password: string;
    from: string;
    /** 差出人の表示名（From: 表示名 <from>）。 */
    name?: string;
  };
}

/** IMAP/SMTP credentials from env vars, if minimally present. */
export function envImapCreds(): ImapCreds | null {
  const { IMAP_HOST, IMAP_USER, IMAP_PASSWORD } = process.env;
  if (!IMAP_HOST || !IMAP_USER || !IMAP_PASSWORD) return null;
  return {
    host: IMAP_HOST,
    port: Number(process.env.IMAP_PORT ?? 993),
    secure: (process.env.IMAP_SECURE ?? "true") !== "false",
    user: IMAP_USER,
    password: IMAP_PASSWORD,
    archiveFolder: process.env.IMAP_ARCHIVE_FOLDER || "Archive",
    trashFolder: process.env.IMAP_TRASH_FOLDER || "Trash",
    junkFolder: process.env.IMAP_JUNK_FOLDER || "Junk",
    sentFolder: process.env.IMAP_SENT_FOLDER || "Sent",
    smtp: {
      host: process.env.SMTP_HOST || IMAP_HOST,
      port: Number(process.env.SMTP_PORT ?? 465),
      secure: (process.env.SMTP_SECURE ?? "true") !== "false",
      user: process.env.SMTP_USER || IMAP_USER,
      password: process.env.SMTP_PASSWORD || IMAP_PASSWORD,
      from: process.env.SMTP_FROM || IMAP_USER,
      name: process.env.SMTP_FROM_NAME || undefined,
    },
  };
}

/** Does this text look like HTML source rather than plain text? */
function looksLikeHtml(s: string): boolean {
  return /<!doctype html|<html[\s>]|<body[\s>]|<table[\s>]|<div[\s>]|<!--\[if /i.test(
    s,
  );
}

/** Convert HTML to readable plain text (comments/doctype/style/script/tags out). */
function stripHtmlText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<!doctype[^>]*>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<(br|\/p|\/div|\/tr|\/li|\/h[1-6])\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t　]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function addr(a?: { name?: string; address?: string }): EmailAddress {
  return { name: a?.name ? repairMojibake(a.name) : undefined, email: a?.address ?? "" };
}

/** Replace `cid:` image refs in HTML with data URLs from inline attachments. */
function embedInlineCids(
  html: string,
  attachments: { cid?: string; content?: Buffer; contentType?: string }[],
): string {
  let out = html;
  for (const a of attachments) {
    if (!a.cid || !a.content || !(a.contentType ?? "").startsWith("image/")) continue;
    const cid = a.cid.replace(/^<|>$/g, "").trim();
    if (!out.includes(`cid:${cid}`)) continue;
    out = out
      .split(`cid:${cid}`)
      .join(`data:${a.contentType};base64,${a.content.toString("base64")}`);
  }
  return out;
}

/** Message-IDs come with or without angle brackets depending on the source
 *  (envelope vs parsed References) — normalize so thread ids compare equal. */
function normId(s?: string | null): string | undefined {
  const t = s?.trim().replace(/^<|>$/g, "");
  return t || undefined;
}

/**
 * Conversation root = the FIRST Message-ID of the References chain (ancestors are
 * listed oldest-first). mailparser usually returns `references` as an array, but
 * some senders pack ids with no spaces (`<a><b><c>`, common with Outlook /
 * groupware mailers). mailparser may hand that back as ONE string, OR — and this
 * is the subtle case — as an ARRAY whose FIRST element is itself that packed
 * string (`["<a><b><c>"]`). Either way, taking the whole thing as the id gives
 * every reply a different, ever-growing threadId and shatters the conversation
 * into many list rows (the reader still bundles, because it walks References
 * server-side — the list looked split while the thread view didn't). So reduce to
 * the first element, then extract just the first "<id>" token from it, whether
 * the value is an array, a clean string, or a packed string.
 */
export function firstReference(refs?: string[] | string | null): string | undefined {
  if (!refs) return undefined;
  const first = Array.isArray(refs) ? refs[0] : refs; // may itself be packed "<a><b>"
  if (first == null) return undefined;
  const s = String(first);
  const m = s.match(/<[^<>]+>/); // first "<id>" token, even when packed w/o spaces
  return normId(m ? m[0] : s.split(/[\s>]+/)[0]);
}

/**
 * How many leading bytes of each message the list fetch pulls. The list only
 * needs a snippet + the attachment flag — NOT the whole message. Fetching full
 * `source` (inline base64 images + attachments) for the newest 50 took 20–50s+
 * on shared IMAP hosts (Lolipop), tripping the socket/connection → "Command
 * failed" → the inbox silently froze on the stale cache. The head is enough for
 * the headers + the leading text part (snippet decodes fine, incl. ISO-2022-JP);
 * full body/attachments still load lazily on open via get(). ~2.5s / 50, measured.
 */
const LIST_SOURCE_BYTES = 64 * 1024;

/** A node of imapflow's BODYSTRUCTURE tree (only the fields we inspect). */
interface BodyStructureNode {
  type?: string;
  disposition?: string;
  parameters?: Record<string, string>;
  dispositionParameters?: Record<string, string>;
  childNodes?: BodyStructureNode[];
}

/**
 * Does this BODYSTRUCTURE tree contain a real (non-inline) attachment? Used for
 * the list's attachment flag, because the lean list fetch truncates `source`, so
 * parseMime can no longer see trailing attachment parts. Mirrors the parseMime
 * filter: a part counts when it is marked `attachment`, or carries a filename and
 * is not text/*, not a calendar invite, and not an inline image.
 */
function hasAttachments(node?: BodyStructureNode): boolean {
  if (!node) return false;
  const type = (node.type ?? "").toLowerCase();
  const disp = (node.disposition ?? "").toLowerCase();
  const filename =
    node.dispositionParameters?.filename ??
    node.dispositionParameters?.name ??
    node.parameters?.name;
  if (disp === "attachment") return true;
  if (
    filename &&
    !type.startsWith("text/") &&
    type !== "text/calendar" &&
    !(type.startsWith("image/") && disp === "inline")
  ) {
    return true;
  }
  for (const child of node.childNodes ?? []) {
    if (hasAttachments(child)) return true;
  }
  return false;
}

export class ImapProvider implements EmailProvider {
  readonly name = "imap";
  /** Configured names — used as fallbacks; the server's reality wins. */
  private folders: Record<MailboxState, string>;
  /** Server-verified folder map (special-use detection), per instance. */
  private resolvedFolders?: Record<MailboxState, string>;
  /** 受信箱の表示開始日 (YYYY-MM-DD)。これより古い受信メールは返さない。 */
  private inboxCutoff?: string;

  constructor(
    private creds: ImapCreds,
    inboxCutoff?: string,
  ) {
    this.folders = {
      inbox: "INBOX",
      archived: creds.archiveFolder,
      trashed: creds.trashFolder,
      junk: creds.junkFolder,
      sent: creds.sentFolder,
    };
    this.inboxCutoff = inboxCutoff;
  }

  private connection(): ImapFlow {
    const c = new ImapFlow({
      host: this.creds.host,
      port: this.creds.port,
      secure: this.creds.secure,
      auth: { user: this.creds.user, pass: this.creds.password },
      logger: false,
      // Bound every stall so a slow/unreachable IMAP server surfaces a clear
      // error within the route's maxDuration instead of hanging (the Sent-copy
      // append also uses this connection). Values are generous enough for
      // normal reads; they only fire on a genuine stall. (ms)
      connectionTimeout: 15_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
    });
    // ImapFlow is an EventEmitter. A socket-level error (e.g. the socketTimeout
    // above firing on a flaky network → ETIMEOUT "Socket timeout") is emitted
    // as an 'error' event; with NO listener, Node rethrows it as an
    // uncaughtException and can take down the whole server process. Handle it
    // here so it is only logged — the in-flight operation's await rejects on
    // its own and the API route's try/catch surfaces a friendly message.
    c.on("error", (err) => {
      recordLog("warn", "imap", `IMAP接続エラー: ${errMsg(err)}`);
    });
    return c;
  }

  /**
   * Resolve the real folder names from the server (RFC 6154 special-use:
   * \Sent \Trash \Archive). Many servers use e.g. "INBOX.Sent Messages" —
   * appending to a configured-but-missing "Sent" silently loses the copy
   * （送信箱が空に見えた実害の原因）. Explicit setting wins only when the
   * folder actually exists; otherwise special-use, then the configured name.
   */
  private async resolveFolders(c: ImapFlow): Promise<Record<MailboxState, string>> {
    if (this.resolvedFolders) return this.resolvedFolders;
    let boxes: { path: string; specialUse?: string }[] = [];
    try {
      boxes = (await c.list()) as { path: string; specialUse?: string }[];
    } catch {
      return this.folders; // LIST unsupported — behave as before
    }
    const exists = (p: string) => boxes.some((b) => b.path === p);
    const byUse = (use: string) => boxes.find((b) => b.specialUse === use)?.path;
    const pick = (configured: string, use: string) =>
      (exists(configured) ? configured : undefined) ?? byUse(use) ?? configured;
    const sent = pick(this.creds.sentFolder, "\\Sent");
    // No archive anywhere → create one in the same namespace as Sent
    // (e.g. "INBOX.Archive" on INBOX.-prefixed servers).
    let archived = pick(this.creds.archiveFolder, "\\Archive");
    if (!exists(archived)) {
      const ns = sent.includes(".") ? sent.slice(0, sent.lastIndexOf(".") + 1) : "";
      archived = `${ns}${this.creds.archiveFolder}`;
      try {
        await c.mailboxCreate(archived);
      } catch {
        /* exists already or server refuses — moves will surface the error */
      }
    }
    this.resolvedFolders = {
      inbox: "INBOX",
      sent,
      trashed: pick(this.creds.trashFolder, "\\Trash"),
      junk: pick(this.creds.junkFolder, "\\Junk"),
      archived,
    };
    return this.resolvedFolders;
  }

  async list(state: MailboxState): Promise<Email[]> {
    const c = this.connection();
    await c.connect();
    const out: Email[] = [];
    try {
      const folders = await this.resolveFolders(c);
      const lock = await c.getMailboxLock(folders[state]);
      try {
        // Fetch the most recent 50 messages with envelope + source.
        const mailbox = c.mailbox;
        const total = typeof mailbox === "object" ? mailbox.exists : 0;
        const start = Math.max(1, total - 49);
        const range = `${start}:*`;
        for await (const msg of c.fetch(range, {
          envelope: true,
          flags: true,
          bodyStructure: true,
          // Head only — see LIST_SOURCE_BYTES. Full body/attachments load on open.
          source: { start: 0, maxLength: LIST_SOURCE_BYTES },
        })) {
          // Guard: a phantom/partial fetch row without a UID would become the
          // bogus id "INBOX:undefined" (empty from/subject) and flash in the
          // inbox until the next sync. Skip it.
          if (msg.uid == null) continue;
          // List payloads stay lean: HTML arrives via get() only.
          out.push({ ...(await this.materialize(msg, state, folders[state])), html: undefined });
        }
      } finally {
        lock.release();
      }
    } finally {
      await c.logout();
    }
    // Horizon: pre-cutoff inbox mail stays on the server but out of view,
    // so archiving the visible mail can actually reach inbox zero.
    const cutoffMs =
      state === "inbox" && this.inboxCutoff ? +new Date(this.inboxCutoff) : NaN;
    const visible = Number.isNaN(cutoffMs)
      ? out
      : out.filter((e) => +new Date(e.date) >= cutoffMs);
    return visible.sort((a, b) => +new Date(b.date) - +new Date(a.date));
  }

  private async materialize(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    msg: any,
    state: MailboxState,
    /** Actual server folder the message lives in (id = `${folder}:${uid}`). */
    folderPath: string,
  ): Promise<Email> {
    const env = msg.envelope ?? {};
    const { text: body, html, refRoot, ics, attachments } = await this.parseMime(msg.source);
    const flags: Set<string> = msg.flags ?? new Set();
    const invite = ics ? (parseIcs(ics) ?? undefined) : undefined;
    const joinUrl = invite?.joinUrl ?? detectJoinUrl(body);
    return {
      id: `${folderPath}:${msg.uid}`,
      // Thread = first id of the References chain (the conversation root).
      // Compliant clients keep it stable across the whole conversation;
      // In-Reply-To covers clients that only set that header.
      threadId: refRoot ?? normId(env.inReplyTo) ?? normId(env.messageId) ?? String(msg.uid),
      from: addr(env.from?.[0]),
      to: (env.to ?? []).map(addr),
      cc: (env.cc ?? []).map(addr),
      bcc: (env.bcc ?? []).map(addr),
      subject: repairMojibake(env.subject ?? "(件名なし)"),
      snippet: body.slice(0, 140),
      body,
      html,
      date: (env.date ?? new Date()).toISOString?.() ?? new Date(env.date).toISOString(),
      read: flags.has("\\Seen"),
      starred: flags.has("\\Flagged"),
      state,
      messageId: env.messageId,
      invite: invite ?? (joinUrl ? { joinUrl } : undefined),
      attachments,
      // Prefer BODYSTRUCTURE (present on the lean list fetch, whose truncated
      // source hides trailing attachment parts). get() fetches full source with
      // no bodyStructure → fall back to the parsed attachments there.
      hasAttachment: msg.bodyStructure
        ? hasAttachments(msg.bodyStructure)
        : (attachments?.length ?? 0) > 0,
    };
  }

  /**
   * Proper MIME parsing (multipart, base64/quoted-printable, legacy charsets
   * like ISO-2022-JP) via mailparser. Returns both the plain text (HTML
   * stripped as fallback) and the original HTML when present.
   */
  private async parseMime(
    source?: Buffer,
  ): Promise<{
    text: string;
    html?: string;
    refRoot?: string;
    ics?: string;
    attachments?: Attachment[];
  }> {
    if (!source) return { text: "" };
    try {
      const parsed = await simpleParser(source, { skipImageLinks: true });
      // Inline images (cid:) → data URLs so they render (bytes are already in
      // parsed.attachments; an iframe can't resolve cid: on its own).
      const html = parsed.html
        ? embedInlineCids(parsed.html, parsed.attachments ?? [])
        : undefined;
      // Conversation root: References lists ancestors oldest-first. Take the
      // FIRST id (handles the packed-string form "<a><b>" — see firstReference).
      const refRoot = firstReference(parsed.references);
      // Meeting invite part (mailparser surfaces text/calendar as attachment).
      const icsPart = parsed.attachments?.find(
        (a) => a.contentType === "text/calendar" || a.filename?.toLowerCase().endsWith(".ics"),
      );
      const ics = icsPart ? icsPart.content.toString("utf8") : undefined;
      // Real attachments: id = index in parsed.attachments (download re-parses
      // and picks the same index). Excluded: the invite, cid-embedded inline
      // parts (logos referenced from the HTML → mailparser sets related=true),
      // and inline IMAGES. NOT excluded: real files marked "inline" — some
      // senders (and password-removal relays) tag zip/pdf attachments as
      // Content-Disposition: inline, and dropping those loses real attachments.
      const attachments: Attachment[] = (parsed.attachments ?? [])
        .map((a, index) => ({ a, index }))
        .filter(
          ({ a }) =>
            a.contentType !== "text/calendar" &&
            !a.filename?.toLowerCase().endsWith(".ics") &&
            !!a.filename &&
            !a.related &&
            !(a.contentDisposition === "inline" && (a.contentType ?? "").startsWith("image/")),
        )
        .map(({ a, index }) => ({
          id: String(index),
          filename: repairMojibake(a.filename ?? "添付ファイル"),
          mimeType: a.contentType ?? "application/octet-stream",
          size: a.size,
        }));
      const plain = parsed.text?.trim();
      // Normally mailparser gives clean text. But if the text part is itself HTML
      // (sender put HTML in text/plain, or no text/plain), render it as HTML and
      // derive clean text — otherwise raw `<!DOCTYPE html>…` shows as the body.
      if (plain && !looksLikeHtml(plain)) {
        return { text: plain, html, refRoot, ics, attachments };
      }
      const rich = html || (plain && looksLikeHtml(plain) ? plain : "");
      if (rich) {
        return {
          text: stripHtmlText(rich),
          html: rich,
          refRoot,
          ics,
          attachments,
        };
      }
      return { text: plain ?? "", refRoot, ics, attachments };
    } catch {
      // Unparseable message — show the raw tail rather than nothing.
      const raw = source.toString("utf8");
      const idx = raw.search(/\r?\n\r?\n/);
      return { text: idx >= 0 ? raw.slice(idx).trim() : raw };
    }
  }

  /** id = `${folderPath}:${uid}` — split on the LAST colon (paths may vary). */
  private splitId(id: string): { folder: string; uid: string } {
    const i = id.lastIndexOf(":");
    return { folder: id.slice(0, i), uid: id.slice(i + 1) };
  }

  /** Fetch one message by UID inside a folder (lock-scoped). */
  private async fetchInFolder(
    c: ImapFlow,
    folder: string,
    uid: string | number,
    opts: Parameters<ImapFlow["fetchOne"]>[1],
  ) {
    const lock = await c.getMailboxLock(folder);
    try {
      return (await c.fetchOne(String(uid), opts, { uid: true })) || null;
    } finally {
      lock.release();
    }
  }

  /**
   * Find a message's CURRENT folder/uid by Message-ID. Needed because IMAP UIDs
   * are per-folder: archiving MOVES the mail to the Archive folder and it gets a
   * NEW uid, so the cached id (`INBOX:uid`) becomes stale — get()/getAttachment()
   * then fail (blank body / 404 download). Search archive first (the common
   * case), then the others.
   */
  private async relocate(
    c: ImapFlow,
    messageId: string,
  ): Promise<{ folder: string; uid: number } | null> {
    const f = await this.resolveFolders(c);
    const mid = messageId.replace(/^<|>$/g, "");
    const folders = [f.archived, f.inbox, f.sent, f.trashed].filter(
      (x, i, a) => x && a.indexOf(x) === i,
    );
    for (const folder of folders) {
      const lock = await c.getMailboxLock(folder);
      try {
        const uids = (await c.search({ header: { "message-id": mid } }, { uid: true })) as number[];
        if (uids?.length) return { folder, uid: uids[uids.length - 1] };
      } catch {
        /* folder unsearchable — try the next */
      } finally {
        lock.release();
      }
    }
    return null;
  }

  async get(id: string, messageIdHint?: string): Promise<Email | null> {
    const { folder, uid } = this.splitId(id);
    const c = this.connection();
    await c.connect();
    try {
      const folders = await this.resolveFolders(c);
      const fetchOpts = { envelope: true, flags: true, source: true } as const;
      let loc: { folder: string; uid: string | number } = { folder, uid };
      let msg = await this.fetchInFolder(c, folder, uid, fetchOpts);
      // Stale id (moved/archived → new UID) → relocate by Message-ID.
      if (!msg && messageIdHint) {
        const r = await this.relocate(c, messageIdHint);
        if (r) {
          loc = r;
          msg = await this.fetchInFolder(c, r.folder, r.uid, fetchOpts);
        }
      }
      if (!msg) return null;
      const state =
        (Object.keys(folders) as MailboxState[]).find((s) => folders[s] === loc.folder) ?? "inbox";
      return await this.materialize(msg, state, loc.folder);
    } finally {
      await c.logout();
    }
  }

  /**
   * Server-side conversation across folders (Inbox / Sent / Archive / Trash) so
   * your own replies (Sent) appear interleaved even when they were never cached.
   * IMAP has no native threading, so we match by the References-chain root
   * (threadId ≈ the root Message-ID — the same key materialize() derives). The
   * route caches the result, so subsequent opens are also complete offline.
   */
  async thread(threadId: string): Promise<Email[]> {
    // Take the first id defensively — a legacy cached threadId may still be the
    // packed-chain form "<root><parent>…" from before firstReference() landed.
    const root = (firstReference(threadId) ?? threadId.replace(/^<|>$/g, "")).trim();
    // uid-fallback thread ids (no Message-ID) can't be matched server-side.
    if (!root.includes("@")) return [];
    const c = this.connection();
    await c.connect();
    const out: Email[] = [];
    const seen = new Set<string>();
    try {
      const f = await this.resolveFolders(c);
      const folders = [f.inbox, f.sent, f.archived, f.trashed].filter(
        (x, i, a) => x && a.indexOf(x) === i,
      );
      for (const folder of folders) {
        const state =
          (Object.keys(f) as MailboxState[]).find((s) => f[s] === folder) ?? "inbox";
        const lock = await c.getMailboxLock(folder);
        try {
          // A thread's members all carry the root in References (or In-Reply-To);
          // the root itself is matched by Message-ID. Union across criteria.
          const uids = new Set<number>();
          const add = async (header: Record<string, string>) => {
            try {
              const r = (await c.search({ header }, { uid: true })) as number[];
              r?.forEach((u) => uids.add(u));
            } catch {
              /* server rejected this header search — skip it */
            }
          };
          await add({ references: root });
          await add({ "in-reply-to": root });
          await add({ "message-id": root });
          if (!uids.size) continue;
          for await (const msg of c.fetch(
            [...uids].join(","),
            { envelope: true, flags: true, bodyStructure: true, source: true },
            { uid: true },
          )) {
            if (msg.uid == null) continue;
            const em = await this.materialize(msg, state, folder);
            const key = em.messageId ?? em.id;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({ ...em, html: undefined });
          }
        } finally {
          lock.release();
        }
      }
    } finally {
      await c.logout();
    }
    return out.sort((a, b) => +new Date(a.date) - +new Date(b.date));
  }

  /** On-demand attachment bytes — re-fetch the message and pick by index. */
  async getAttachment(id: string, attachmentId: string, messageIdHint?: string) {
    const { folder, uid } = this.splitId(id);
    const c = this.connection();
    await c.connect();
    try {
      let msg = await this.fetchInFolder(c, folder, uid, { source: true });
      // Stale id after archiving → relocate by Message-ID so the download works.
      if (!msg?.source && messageIdHint) {
        const r = await this.relocate(c, messageIdHint);
        if (r) msg = await this.fetchInFolder(c, r.folder, r.uid, { source: true });
      }
      if (!msg?.source) return null;
      const parsed = await simpleParser(msg.source, { skipImageLinks: true });
      const att = parsed.attachments?.[Number(attachmentId)];
      if (!att) return null;
      return {
        filename: repairMojibake(att.filename ?? "添付ファイル"),
        mimeType: att.contentType ?? "application/octet-stream",
        content: att.content as Buffer,
      };
    } finally {
      await c.logout();
    }
  }

  /**
   * Full-history server search via IMAP SEARCH, across inbox/archive/sent.
   * From/subject/body run as separate searches and union (binary IMAP OR
   * nesting varies by server). Body search speed depends on the server —
   * acceptable because this only runs on demand.
   */
  async search(query: string, limit = 30): Promise<Email[]> {
    const q = query.trim();
    if (!q) return [];
    const c = this.connection();
    await c.connect();
    const out: Email[] = [];
    try {
      const folders = await this.resolveFolders(c);
      for (const state of ["inbox", "archived", "sent"] as MailboxState[]) {
        try {
          const lock = await c.getMailboxLock(folders[state]);
          try {
            const uids = new Set<number>();
            for (const criteria of [{ from: q }, { subject: q }, { body: q }]) {
              const found = await c.search(criteria, { uid: true });
              for (const u of found || []) uids.add(u);
            }
            // Newest first; cap per folder so one folder can't flood.
            const picked = [...uids].sort((a, b) => b - a).slice(0, limit);
            if (picked.length) {
              for await (const msg of c.fetch(
                picked.join(","),
                { envelope: true, flags: true, bodyStructure: true, source: true },
                { uid: true },
              )) {
                out.push({ ...(await this.materialize(msg, state, folders[state])), html: undefined });
              }
            }
          } finally {
            lock.release();
          }
        } catch {
          /* folder may not exist (e.g. no Archive) — search the rest */
        }
      }
    } finally {
      await c.logout();
    }
    return out
      .sort((a, b) => +new Date(b.date) - +new Date(a.date))
      .slice(0, limit);
  }

  async setState(id: string, state: MailboxState): Promise<void> {
    const { folder, uid } = this.splitId(id);
    const c = this.connection();
    await c.connect();
    try {
      const folders = await this.resolveFolders(c);
      const lock = await c.getMailboxLock(folder);
      try {
        await c.messageMove(uid, folders[state], { uid: true });
      } finally {
        lock.release();
      }
    } finally {
      await c.logout();
    }
  }

  async setStateBatch(ids: string[], state: MailboxState): Promise<void> {
    if (!ids.length) return;
    // Group by source folder; one messageMove (UID set) per folder, one
    // connection total — instead of connect+move+logout per message.
    const byFolder = new Map<string, string[]>();
    for (const id of ids) {
      const { folder, uid } = this.splitId(id);
      const arr = byFolder.get(folder);
      if (arr) arr.push(uid);
      else byFolder.set(folder, [uid]);
    }
    const c = this.connection();
    await c.connect();
    try {
      const folders = await this.resolveFolders(c);
      for (const [folder, uids] of byFolder) {
        const lock = await c.getMailboxLock(folder);
        try {
          // imapflow accepts a comma-separated UID set as the range.
          await c.messageMove(uids.join(","), folders[state], { uid: true });
        } finally {
          lock.release();
        }
      }
    } finally {
      await c.logout();
    }
  }

  async setRead(id: string, read: boolean): Promise<void> {
    const { folder, uid } = this.splitId(id);
    const c = this.connection();
    await c.connect();
    try {
      const lock = await c.getMailboxLock(folder);
      try {
        if (read) await c.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
        else await c.messageFlagsRemove(uid, ["\\Seen"], { uid: true });
      } finally {
        lock.release();
      }
    } finally {
      await c.logout();
    }
  }

  async setStarred(id: string, starred: boolean): Promise<void> {
    const { folder, uid } = this.splitId(id);
    const c = this.connection();
    await c.connect();
    try {
      const lock = await c.getMailboxLock(folder);
      try {
        if (starred) await c.messageFlagsAdd(uid, ["\\Flagged"], { uid: true });
        else await c.messageFlagsRemove(uid, ["\\Flagged"], { uid: true });
      } finally {
        lock.release();
      }
    } finally {
      await c.logout();
    }
  }

  async remove(id: string): Promise<void> {
    const { folder, uid } = this.splitId(id);
    const c = this.connection();
    await c.connect();
    try {
      const lock = await c.getMailboxLock(folder);
      try {
        await c.messageDelete(uid, { uid: true });
      } finally {
        lock.release();
      }
    } finally {
      await c.logout();
    }
  }

  async send(
    message: OutgoingMessage,
  ): Promise<{ messageId?: string; warning?: string; sent?: Email }> {
    // Build the RFC822 message once so the copy saved to the Sent folder is
    // byte-identical to what went out. SMTP itself never stores sent mail —
    // without the IMAP APPEND below, sent messages would simply vanish.
    const mail = {
      // Address object so MailComposer RFC2047-encodes Japanese names and
      // recipients see 「表示名 <addr>」 instead of the bare address.
      from: { name: this.creds.smtp.name ?? "", address: this.creds.smtp.from },
      to: message.to.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)),
      cc: message.cc?.map((a) => a.email),
      bcc: message.bcc?.map((a) => a.email),
      subject: message.subject,
      text: message.body,
      // html present ⇒ MailComposer emits multipart/alternative (text+html),
      // and multipart/mixed when attachments are also present.
      html: message.html,
      // MailComposer builds multipart/mixed natively from base64 attachments;
      // a `cid` makes the part inline (multipart/related) for HTML images.
      attachments: message.attachments?.map((a) => ({
        filename: a.filename,
        content: a.content,
        encoding: "base64" as const,
        contentType: a.mimeType,
        ...(a.cid ? { cid: a.cid, contentDisposition: "inline" as const } : {}),
      })),
      inReplyTo: message.inReplyTo,
      // Keep the conversation root first in References so every depth of the
      // thread resolves to the same root (threadId is that root Message-ID —
      // include it only when it actually looks like one, not a uid fallback).
      references: [
        message.threadId?.includes("@") ? `<${message.threadId.replace(/^<|>$/g, "")}>` : "",
        message.inReplyTo ?? "",
      ].filter((v, i, arr) => v && arr.indexOf(v) === i),
    };
    const raw = await new MailComposer(mail).compile().build();

    const transport = nodemailer.createTransport({
      host: this.creds.smtp.host,
      port: this.creds.smtp.port,
      secure: this.creds.smtp.secure,
      auth: { user: this.creds.smtp.user, pass: this.creds.smtp.password },
      // Without these, a slow/unreachable SMTP server waits on nodemailer's
      // long defaults (socketTimeout = 1h) and the send appears to hang until
      // the route's maxDuration kills it. Bound them so failure is fast and
      // clear, well within maxDuration. (ms)
      connectionTimeout: 15_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
    const info = await transport.sendMail({
      envelope: {
        from: this.creds.smtp.from,
        to: [...message.to, ...(message.cc ?? []), ...(message.bcc ?? [])].map((a) => a.email),
      },
      raw,
    });

    // Save a copy to the Sent folder. Non-fatal: the mail already went out.
    // MailComposer never puts Bcc into the generated message (so recipients
    // can't see it) — re-add it to OUR copy only, as the sending record (証跡).
    let stored = raw;
    if (message.bcc?.length) {
      const headerEnd = raw.indexOf("\r\n\r\n");
      if (headerEnd >= 0) {
        const bccLine = `Bcc: ${message.bcc.map((a) => a.email).join(", ")}\r\n`;
        stored = Buffer.concat([
          raw.subarray(0, headerEnd + 2),
          Buffer.from(bccLine, "utf8"),
          raw.subarray(headerEnd + 2),
        ]);
      }
    }
    // Save the copy to the Sent folder OFF the critical path. The mail already
    // went out (SMTP returned above = irreversible success), so the user must
    // NOT wait on this slow/variable IMAP step (connect→append→logout). It used
    // to run synchronously here, making 送信 spin for tens of seconds and even
    // exceed the client timeout — so a SUCCESSFUL send looked failed and the tab
    // never closed (same「後片付けをクリティカルパスに置かない」lesson as #371,
    // server-side this time). Fire-and-forget + logged; the sent-cache refresh
    // (send route's after()) and normal polling reconcile the real 送信箱.
    void this.appendToSent(stored);

    // Optimistic Sent copy: cache it immediately so 送信済み shows the mail at
    // once (the real server copy lands via the background append + the sent
    // re-list). id is marked `pending:` so the live sent list can dedupe it by
    // messageId once the real UID-keyed copy arrives (see prunePendingSent).
    const sent: Email = {
      id: `pending:${info.messageId ?? Date.now().toString(36)}`,
      threadId: message.threadId ?? info.messageId ?? "",
      from: { name: this.creds.smtp.name ?? "", email: this.creds.smtp.from },
      to: message.to,
      cc: message.cc,
      bcc: message.bcc,
      subject: message.subject,
      snippet: (message.body ?? "").slice(0, 140),
      body: message.body ?? "",
      html: message.html,
      date: new Date().toISOString(),
      read: true,
      state: "sent",
      messageId: info.messageId,
    };
    return { messageId: info.messageId, sent };
  }

  /** Append a sent copy to the Sent folder (best-effort, background). Bounded so
   *  a stalled IMAP connection can't linger; failures are logged, never thrown. */
  private async appendToSent(stored: Buffer): Promise<void> {
    try {
      const c = this.connection();
      await c.connect();
      try {
        const folders = await this.resolveFolders(c);
        await c.append(folders.sent, stored, ["\\Seen"]);
      } finally {
        await c.logout();
      }
    } catch (e) {
      recordLog("warn", "send", `送信箱への控え保存に失敗（送信は成功）: ${errMsg(e)}`);
    }
  }
}
