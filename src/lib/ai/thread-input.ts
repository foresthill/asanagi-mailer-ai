import type { Email } from "@/lib/types";
import { cleanForAI } from "./clean";

/**
 * Prepare mail text for reply prompts (docs/14 段階0).
 *
 * Measured before this existed: 164 of 165 history items were cut at 500 chars
 * and 130 of them spent that budget on quoted text the model already had. So we
 * drop quotes first and only then apply a budget, favouring the newest mail.
 *
 * Pure text in / text out. Callers must run it BEFORE masking, so that whatever
 * it returns still goes through the PiiMasker.
 */

/** A line that introduces quoted history ("On … wrote:", "差出人:", …). */
function isQuoteIntro(line: string): boolean {
  const l = line.trim();
  return (
    /^On\b.*\bwrote:$/i.test(l) ||
    /^\d{4}(年|[/／-])\d{1,2}(月|[/／-])\d{1,2}.*([:：]|wrote|書きました[。:：]?)$/.test(l) ||
    /<[^@\s<>]+@[^>\s]+>\s*(のメール)?\s*[:：]$/.test(l) ||
    /^-{2,}\s*(Original Message|Forwarded message|元のメッセージ|転送(された)?メッセージ)\s*-{2,}/i.test(l)
  );
}

/** Outlook puts a bare header block (差出人/From + 送信日時/Sent) above the quote. */
function isOutlookHeader(lines: string[], i: number): boolean {
  if (!/^(差出人|From)\s*[:：]/i.test(lines[i].trim())) return false;
  return lines
    .slice(i + 1, i + 5)
    .some((l) => /^(送信日時|日時|宛先|件名|Sent|Date|To|Subject)\s*[:：]/i.test(l.trim()));
}

export interface SplitMail {
  /** What the sender wrote in this mail. */
  own: string;
  /** Older mail quoted inside it. */
  quoted: string;
  /** True when answers are written between/below quoted lines. */
  inline: boolean;
}

export function splitMail(raw: string): SplitMail {
  const lines = cleanBody(raw).split("\n");
  const own: string[] = [];
  const quoted: string[] = [];
  let inline = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*>/.test(line)) {
      quoted.push(line.replace(/^[\s>]+/, ""));
      continue;
    }
    if (isQuoteIntro(line) || isOutlookHeader(lines, i)) {
      const next = lines.slice(i + 1).find((l) => l.trim());
      if (next && /^\s*>/.test(next)) {
        // ">" marks the quote itself, so answers written below it survive.
        quoted.push(line);
        continue;
      }
      // Unmarked quote: everything below is history, there is no way to tell.
      quoted.push(...lines.slice(i));
      break;
    }
    if (line.trim() && quoted.some((l) => l.trim())) inline = true;
    own.push(line);
  }
  return { own: tidy(own), quoted: tidy(quoted), inline };
}

/** cleanForAI strips anything tag-like, which would also eat "<a@b.c>" and any
 *  "<" in plain text — so only run it on bodies that really contain HTML. */
function cleanBody(raw: string): string {
  const s = raw ?? "";
  const isHtml = /<(html|body|div|p|br|table|span|style|blockquote)\b[^>]*>|<!--/i.test(s);
  return (isHtml ? cleanForAI(s) : s).replace(/\r\n?/g, "\n");
}

function tidy(lines: string[]): string {
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…（以下略）` : s;
}

const PER_MESSAGE = 1500;

/**
 * Past messages (oldest first) reduced to what each sender actually wrote.
 * The budget is spent newest-first: the latest exchange decides the reply.
 */
export function prepareHistory(
  history: Email[] | undefined,
  excludeId: string | undefined,
  budget = 6000,
  max = 12,
): Email[] {
  const out: Email[] = [];
  let left = budget;
  const items = (history ?? []).filter((m) => m.id !== excludeId).slice(-max);
  for (const m of items.reverse()) {
    if (left < 200) break;
    const s = splitMail(m.body || m.html || "");
    // Quote-only mail (a bare forward): the quote IS the content.
    const text = clip(s.own || s.quoted, Math.min(PER_MESSAGE, left));
    if (!text) continue;
    left -= text.length;
    out.push({ ...m, body: text });
  }
  return out.reverse();
}

/**
 * The mail being answered. Quotes are dropped when the history already carries
 * them, kept when they are the only record of the conversation, and left in
 * place for inline answers (「はい」 means nothing without the line above it).
 */
export function prepareTarget(email: Email, hasHistory: boolean): Email {
  const raw = email.body || email.html || "";
  const s = splitMail(raw);
  let body: string;
  if (s.inline) body = clip(cleanBody(raw).trim(), 6000);
  else if (!s.own) body = clip(s.quoted, 6000);
  else if (hasHistory || !s.quoted) body = clip(s.own, 4000);
  else
    body = `${clip(s.own, 4000)}\n\n（以下はこのメールに引用されていた過去のやりとり）\n${clip(s.quoted, 3000)}`;
  return { ...email, body };
}
