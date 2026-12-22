"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, Copy, Check, Trash2, ArrowUp, MessageCircle, Wand2 } from "lucide-react";
import type { Email } from "@/lib/types";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";

/**
 * 返信コンポーザの「相談」モード。添削（本文を書き換える）とは別に、書き方の相談を
 * その場でマルチターンで行う。「"承知しました" は英語で？」「この依頼を丁寧に断る
 * 言い方は？」等。元メール＋書きかけの下書きを参考情報として渡すが、本文は一切
 * 書き換えない（コピーして使う）。`/api/ai/ask` の assist モードを叩く。
 *
 * 下書きは getDraft() で送信時に都度取得する（最新の編集内容を参照するため）。
 */

type Turn = { role: "user" | "assistant"; content: string };

export function ComposerChat({
  contextMessages,
  getDraft,
  aiConfigured,
  onApplyInstruction,
}: {
  contextMessages: Email[];
  getDraft: () => string;
  aiConfigured: boolean;
  /**
   * 「直す」: 指示を現在の下書きに accept/reject 差分として当てる（親＝ReplyComposer の
   * runSuggest に接続）。直前までの会話を文脈として渡す。戻り値は適用結果（変更数・AI
   * 有無）。未指定なら従来どおり「相談（きく）」専用パネルとして振る舞う。
   */
  onApplyInstruction?: (
    instruction: string,
    chat: Turn[],
  ) => Promise<{ changes: number; ai: boolean } | null>;
}) {
  const { t, locale } = useI18n();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);

  // 新しいターンが増えたら最下部へ。
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [turns]);

  const busy = streaming || applying;

  const send = async () => {
    const q = input.trim();
    if (!q || busy) return;
    setError(null);
    setInput("");
    // 直前までのやりとりを chat として渡し、新しい質問は question で送る。
    const prior = turns;
    setTurns((ts) => [...ts, { role: "user", content: q }, { role: "assistant", content: "" }]);
    setStreaming(true);
    try {
      const res = await fetch("/api/ai/ask", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mode: "assist",
          messages: contextMessages,
          draft: getDraft(),
          question: q,
          chat: prior,
          locale,
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error ?? t("composer.chat.failed"));
      }
      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      let acc = "";
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          acc += decoder.decode(value, { stream: true });
          setTurns((ts) => {
            const next = [...ts];
            next[next.length - 1] = { role: "assistant", content: acc };
            return next;
          });
        }
        acc += decoder.decode();
        setTurns((ts) => {
          const next = [...ts];
          next[next.length - 1] = { role: "assistant", content: acc };
          return next;
        });
      }
      // 空応答なら空のアシスタント枠を取り除く。
      if (!acc.trim()) {
        setTurns((ts) => ts.slice(0, -1));
        setError(t("composer.chat.failed"));
      }
    } catch (e) {
      setTurns((ts) => ts.slice(0, -1)); // 失敗したアシスタント枠を外す
      setError(e instanceof Error ? e.message : t("composer.chat.failed"));
    } finally {
      setStreaming(false);
    }
  };

  // 「直す」: 指示を本文に差分適用する。会話には指示と「N箇所提案」の結果ターンを残し、
  // 直前までのやりとりを文脈として親へ渡す（「じゃあ結びも柔らかく」等を解決するため）。
  const apply = async () => {
    const q = input.trim();
    if (!q || busy || !onApplyInstruction) return;
    setError(null);
    setInput("");
    const prior = turns;
    setTurns((ts) => [...ts, { role: "user", content: q }]);
    setApplying(true);
    try {
      const result = await onApplyInstruction(q, prior);
      const note =
        result == null
          ? t("composer.chat.applyFailed")
          : result.changes > 0
            ? t("composer.chat.applied").replace("{count}", String(result.changes))
            : result.ai === false
              ? t("composer.chat.appliedNoKey")
              : t("composer.chat.appliedNone");
      setTurns((ts) => [...ts, { role: "assistant", content: note }]);
    } catch (e) {
      setTurns((ts) => [...ts, { role: "assistant", content: t("composer.chat.applyFailed") }]);
      setError(e instanceof Error ? e.message : t("composer.chat.applyFailed"));
    } finally {
      setApplying(false);
    }
  };

  const clear = () => {
    if (busy) return;
    setTurns([]);
    setError(null);
  };

  return (
    <div className="flex h-full flex-col">
      <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
        <div className="flex items-start gap-1.5 rounded-xl bg-surface px-3 py-2.5 text-xs leading-relaxed text-fg-muted">
          <MessageCircle className="mt-0.5 size-3.5 shrink-0 text-accent" />
          <span>{t("composer.chat.hint")}</span>
        </div>

        {turns.length === 0 && (
          <p className="px-1 text-xs leading-relaxed text-fg-subtle">
            {t("composer.chat.empty")}
          </p>
        )}

        {turns.map((turn, i) =>
          turn.role === "user" ? (
            <div key={i} className="flex justify-end">
              <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-accent px-3 py-2 text-sm text-accent-fg">
                {turn.content}
              </div>
            </div>
          ) : (
            <div key={i} className="flex flex-col gap-1">
              <div className="max-w-[92%] rounded-2xl rounded-bl-md border border-border bg-surface px-3 py-2">
                <div className="whitespace-pre-wrap text-sm leading-6 text-fg/90">
                  {turn.content}
                  {streaming && i === turns.length - 1 && (
                    <span className="ml-0.5 inline-block h-4 w-1.5 animate-pulse bg-accent/60 align-text-bottom" />
                  )}
                </div>
              </div>
              {turn.content.trim() && !(streaming && i === turns.length - 1) && (
                <CopyBtn text={turn.content} label={t("composer.chat.copy")} />
              )}
            </div>
          ),
        )}

        {error && <p className="px-1 text-xs text-high">{error}</p>}
      </div>

      <div className="border-t border-border p-3">
        {turns.length > 0 && (
          <div className="mb-1.5 flex justify-end">
            <button
              onClick={clear}
              disabled={busy}
              className="inline-flex items-center gap-1 text-[11px] text-fg-subtle transition-colors hover:text-fg disabled:opacity-50"
            >
              <Trash2 className="size-3" />
              {t("composer.chat.clear")}
            </button>
          </div>
        )}
        <div className="flex items-end gap-2 rounded-xl border border-border bg-surface px-3 py-2 focus-within:border-accent">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onCompositionStart={() => (composingRef.current = true)}
            onCompositionEnd={() => (composingRef.current = false)}
            onKeyDown={(e) => {
              // 日本語IMEの確定Enterで送信しないよう、⌘/Ctrl+Enter に限定。既定は「直す」
              // （本機能の主目的）。相談だけしたいときは「きく」ボタン。
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !composingRef.current) {
                e.preventDefault();
                if (onApplyInstruction) void apply();
                else void send();
              }
            }}
            rows={3}
            placeholder={
              aiConfigured
                ? t("composer.chat.placeholder")
                : t("composer.chat.disabled")
            }
            disabled={!aiConfigured || busy}
            className="max-h-48 min-h-[4.5rem] flex-1 resize-none bg-transparent text-sm outline-none placeholder:text-fg-subtle disabled:opacity-50"
          />
          <div className="flex shrink-0 flex-col items-stretch gap-1">
            {onApplyInstruction && (
              <button
                onClick={() => void apply()}
                disabled={!aiConfigured || busy || !input.trim()}
                title={t("composer.chat.applyTitle")}
                className="inline-flex h-7 items-center justify-center gap-1 rounded-lg bg-accent px-2.5 text-xs font-medium text-accent-fg transition-opacity disabled:opacity-40"
              >
                {applying ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Wand2 className="size-3.5" />
                )}
                {t("composer.chat.apply")}
              </button>
            )}
            <button
              onClick={() => void send()}
              disabled={!aiConfigured || busy || !input.trim()}
              title={onApplyInstruction ? t("composer.chat.askTitle") : t("composer.chat.send")}
              className={cn(
                "inline-flex h-7 items-center justify-center gap-1 rounded-lg px-2.5 text-xs font-medium transition-opacity disabled:opacity-40",
                onApplyInstruction
                  ? "border border-border text-fg-muted hover:text-fg"
                  : "bg-accent text-accent-fg",
              )}
            >
              {streaming ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : onApplyInstruction ? (
                t("composer.chat.ask")
              ) : (
                <ArrowUp className="size-4" />
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function CopyBtn({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {
          /* clipboard unavailable */
        }
      }}
      className={cn(
        "inline-flex w-fit items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-fg-subtle transition-colors hover:bg-surface-2 hover:text-fg",
      )}
    >
      {done ? (
        <Check className="size-3 text-emerald-600" />
      ) : (
        <Copy className="size-3" />
      )}
      {label}
    </button>
  );
}
