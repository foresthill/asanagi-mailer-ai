import type { UIMessage } from "ai";
import type { EmailAddress } from "@/lib/types";
import type { Locale } from "@/lib/i18n";
import { decodeEntities } from "@/lib/email/encoding";

/**
 * HTML mail → readable plain text (for "全文コピー"). Block tags become line
 * breaks, list items become bullets, all remaining tags are stripped and
 * entities decoded — so copying an HTML mail yields text, never markup.
 */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<li[^>]*>/gi, "\n・")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|tr|li|ul|ol|h[1-6]|blockquote|table)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t 　]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function initials(addr: EmailAddress): string {
  const base = addr.name?.trim() || addr.email;
  const parts = base.split(/[\s@.]+/).filter(Boolean);
  return (
    (parts[0]?.[0] ?? "?").toUpperCase() + (parts[1]?.[0]?.toUpperCase() ?? "")
  );
}

export function displayName(addr: EmailAddress): string {
  return addr.name?.trim() || addr.email;
}

/** Deterministic pleasant color from a string (for avatars). */
export function avatarColor(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) % 360;
  return `hsl(${h} 52% 58%)`;
}

/** UI 言語 (Locale) → toLocale* 用の BCP-47 タグ。日付の見た目をUI言語に追従させる。 */
const LOCALE_TAG: Record<Locale, string> = {
  ja: "ja-JP",
  en: "en-US",
  fr: "fr-FR",
  zh: "zh-CN",
};

export function relativeTime(iso: string, locale: Locale = "ja"): string {
  const d = new Date(iso);
  const diff = Date.now() - d.getTime();
  const min = 60_000;
  const hr = 60 * min;
  const day = 24 * hr;
  // 7日より前は絶対表示。曜日は暦から計算で一意に決まる値（外部データ不要・正確）。
  if (diff >= 7 * day) {
    return d.toLocaleDateString(LOCALE_TAG[locale], {
      month: "numeric",
      day: "numeric",
      weekday: "short",
    });
  }
  // 7日以内は相対表示。日本語は手調整の文言（従来通り）、他ロケールは Intl に委ねる。
  if (locale === "ja") {
    if (diff < min) return "たった今";
    if (diff < hr) return `${Math.floor(diff / min)}分前`;
    if (diff < day) return `${Math.floor(diff / hr)}時間前`;
    return `${Math.floor(diff / day)}日前`;
  }
  const rtf = new Intl.RelativeTimeFormat(LOCALE_TAG[locale], { numeric: "auto" });
  if (diff < min) return rtf.format(0, "second");
  if (diff < hr) return rtf.format(-Math.floor(diff / min), "minute");
  if (diff < day) return rtf.format(-Math.floor(diff / hr), "hour");
  return rtf.format(-Math.floor(diff / day), "day");
}

/**
 * 絶対表示（コンパクト）: 日付＋時刻。今年は年を省き、昨年以前は年も出す。曜日は付けない。
 * 相対表示の代わりに一覧で使う（設定で切替）。書式・時刻表記はロケールに追従する。
 */
export function absoluteCompact(iso: string, locale: Locale = "ja"): string {
  const d = new Date(iso);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString(LOCALE_TAG[locale], {
    year: sameYear ? undefined : "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// 既定 locale は "ja"。compose.ts（送信メールの引用見出し）は locale を渡さないので
// 従来どおり ja-JP 固定の出力になり、送信メール本文は変わらない。
export function fullTime(iso: string, locale: Locale = "ja"): string {
  return new Date(iso).toLocaleString(LOCALE_TAG[locale], {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * A compact preview that skips boilerplate openers — the honorific address
 * line (「〜様」), the standard greeting (「お世話になっております」etc.), quoted
 * history (「>」) and separators — so distinct messages read differently in a
 * dense list (the outline rail). Pure string work, no AI. Falls back to the
 * snippet/subject when nothing substantive remains (e.g. a one-line greeting).
 */
export function bodyPreview(email: {
  body?: string;
  snippet?: string;
  subject?: string;
}): string {
  const raw = (email.body || email.snippet || "")
    .replace(/\r/g, "")
    .replace(/　/g, " ");
  const lines = raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const isBoiler = (l: string) =>
    (l.length <= 24 && /(様|さま|さん|殿|御中)$/.test(l)) || // 宛名行
    // 会社名だけの行（宛名の一部）。句読点を含まない短い行に限定して誤爆を防ぐ。
    (l.length <= 30 &&
      !/[。！？!?]/.test(l) &&
      (/^(株式会社|有限会社|合同会社)/.test(l) ||
        /(株式会社|有限会社|合同会社|御中)$/.test(l))) ||
    /(お世話に(なって|なり)|いつもお世話|大変お世話|ご無沙汰|恐れ入り|平素|拝啓|突然のご連絡|ご連絡(いたしました|申し上げ))/.test(
      l,
    ) || // 定型挨拶
    /^>/.test(l) || // 引用
    /^[-—=_*]{2,}$/.test(l); // 区切り線
  const kept = lines.filter((l) => !isBoiler(l));
  let text = (kept.length ? kept : lines).join(" ").replace(/\s+/g, " ").trim();
  // Strip a leading self-introduction「〜の〜です。」(会社の氏名です) — it repeats
  // across a thread and crowds out the real content. Require a「の」so short
  // content sentences ending in「です。」aren't dropped.
  const selfIntro = text.match(
    /^[^。.！？!?]{2,30}の[^。.！？!?]{1,15}(です|でございます|と申します)[。.]/,
  );
  if (selfIntro && text.length > selfIntro[0].length + 4) {
    text = text.slice(selfIntro[0].length).trim();
  }
  return text || email.snippet || email.subject || "";
}

/** Extract the concatenated text of a UIMessage's text parts. */
export function messageText(m: UIMessage): string {
  return m.parts
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("");
}
