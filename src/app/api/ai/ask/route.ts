import { NextResponse } from "next/server";
import { streamText, type ModelMessage } from "ai";
import { loadActiveAIConfig, resolveModel } from "@/lib/ai/model";
import { langDirective } from "@/lib/ai/prompts";
import { PiiMasker, auditOutgoing } from "@/lib/ai/pii";
import { cleanForAI } from "@/lib/ai/clean";
import { logAiUsage } from "@/lib/db";
import type { Email } from "@/lib/types";

export const maxDuration = 60;

/**
 * AI Q&A / 相談（2モード）。どちらも text/plain でストリーミングし、PII マスクの
 * 関所を通す（構造化PIIはマスクして送り、マスクトークンが完成した安全な部分だけ
 * 逐次復元）。クリック時だけ呼ぶ（自動生成しない）。回答生成なのでメインモデル。
 *
 * - mode="read"（既定）: 読む時の「このメールについて質問」。与えられたメール
 *   （会話）の内容だけを根拠に答える。単発（履歴なし）。
 * - mode="assist": 書く時の「相談」。元メール＋書きかけの下書きを参考に、言い回し・
 *   翻訳・敬語などの相談へ答える（本文は書き換えない）。`chat` で過去のやりとりを
 *   渡すとマルチターンで続けられる。「仏語で何という？」のような本文外の質問も可。
 */
const MAX_MESSAGES = 40;
// 1通表示なら本文を丸ごと（長いメルマガも全部）見られるよう大きく取る。会話
// （複数通）のときは肥大化を防ぐため1通あたりは控えめにする（返信は普通短い）。
const BODY_CAP_SINGLE = 50000;
const BODY_CAP_THREAD = 4000;
const MAX_QUESTION = 1000;
// 相談（assist）用の上限。下書きは普通短いが、長文の相談も通るよう広めに。履歴は
// 直近のみ（弱いローカルモデルの文脈窓・肥大化対策）。各ターンの本文も控えめに。
const DRAFT_CAP = 20000;
const MAX_CHAT_TURNS = 16;
const CHAT_TURN_CAP = 4000;

type ChatTurn = { role: "user" | "assistant"; content: string };

const SYSTEM_READ = `あなたはメールを読む人の助手です。与えられたメール（または会話）の内容だけを根拠に、ユーザーの質問へ簡潔に答えます。
- 本文に書かれていないことは推測せず「メールには書かれていません」と答える。
- 日付・金額・担当・依頼内容など、具体は本文から正確に引く。
- 長文にせず、要点を先に。箇条書きが向く場合は使う。`;

const SYSTEM_ASSIST = `あなたはメールを書く人の作文アシスタントです。相手のメールや書きかけの下書きを参考に、言い回し・翻訳・敬語・表現の相談へ答えます。
- 「〜は英語／フランス語で何という？」のような本文外の質問にも具体的に答える。
- 返信文そのものを勝手に全部書き換えるのではなく、相談相手として短く的確に答える（必要なら例文を示す）。
- 事実（日付・金額・依頼内容など）は与えられた文面から正確に引き、分からないことは推測せず正直に答える。
- 長文にせず要点を先に。例文はそのまま使えるよう具体的に。`;

export async function POST(req: Request) {
  const body = (await req.json()) as {
    messages?: Email[];
    question: string;
    chat?: ChatTurn[];
    mode?: "read" | "assist";
    draft?: string;
    locale?: string;
  };
  const { question, locale } = body;
  const mode = body.mode === "assist" ? "assist" : "read";
  const emails = body.messages ?? [];
  // read モードはメールが無いと答えようがない。assist は本文外の相談もあるため任意。
  if (mode === "read" && !emails.length) {
    return NextResponse.json({ error: "メールがありません" }, { status: 400 });
  }
  const q = (question ?? "").trim().slice(0, MAX_QUESTION);
  if (!q) {
    return NextResponse.json({ error: "質問を入力してください" }, { status: 400 });
  }

  const cfg = await loadActiveAIConfig();
  if (!cfg.configured) {
    return NextResponse.json(
      {
        error:
          "AIが未設定です（接続設定でキー、またはローカルOllamaのエンドポイントを設定してください）",
      },
      { status: 400 },
    );
  }

  const ordered = [...emails].sort(
    (a, b) => +new Date(a.date) - +new Date(b.date),
  );
  const window = ordered.slice(-MAX_MESSAGES);
  const bodyCap = window.length > 1 ? BODY_CAP_THREAD : BODY_CAP_SINGLE;
  const draft =
    mode === "assist" ? (body.draft ?? "").slice(0, DRAFT_CAP) : "";
  const chat = (mode === "assist" ? (body.chat ?? []) : [])
    .filter((c) => c && (c.role === "user" || c.role === "assistant") && c.content)
    .slice(-MAX_CHAT_TURNS)
    .map((c) => ({ role: c.role, content: c.content.slice(0, CHAT_TURN_CAP) }));

  try {
    const masker = new PiiMasker();
    if (cfg.piiMask && cfg.nerMask) {
      await masker.learnEntities([
        ...window.flatMap((m) => [m.from?.name, m.subject, m.body || m.snippet]),
        draft,
        ...chat.map((c) => c.content),
      ]);
    }
    const m = (s: string | undefined) =>
      cfg.piiMask ? masker.mask(s ?? "") : (s ?? "");

    const transcript = window
      .map((e, i) => {
        const who =
          e.state === "sent" ? "自分" : m(e.from?.name) || m(e.from?.email);
        const date = e.date ? new Date(e.date).toLocaleString("ja-JP") : "";
        // HTMLメールは text/plain(e.body) が目次だけのことが多い。記事全文は e.html
        // 側にあるので、HTMLがあればそれを本文化して使う（cleanForAIがタグを除去）。
        const bd = m(cleanForAI(e.html || e.body || e.snippet)).slice(0, bodyCap);
        return `--- [${i + 1}] ${date} / ${who} / 件名: ${m(e.subject)}\n${bd}`;
      })
      .join("\n\n");

    // --- モデル呼び出しの組み立て（read=単発prompt / assist=文脈system＋会話messages） ---
    const system =
      (mode === "assist" ? SYSTEM_ASSIST : SYSTEM_READ) + langDirective(locale);
    let result: ReturnType<typeof streamText>;
    let logged: string;

    if (mode === "assist") {
      const ctxParts: string[] = [];
      if (window.length) {
        ctxParts.push(
          window.length > 1
            ? `# 相手との会話（古い順・${window.length}通）\n${transcript}`
            : `# 相手のメール\n${transcript}`,
        );
      }
      if (draft.trim()) {
        ctxParts.push(`# 書きかけの返信（下書き）\n${m(draft)}`);
      }
      const context = ctxParts.join("\n\n");
      const sys = context
        ? `${system}\n\n以下は相談の参考情報です（この下書きを勝手に全文書き換えないこと）。\n\n${context}`
        : system;
      const convo: ModelMessage[] = [
        ...chat.map((c) => ({ role: c.role, content: m(c.content) }) as ModelMessage),
        { role: "user", content: m(q) },
      ];
      result = streamText({
        model: resolveModel(cfg),
        maxOutputTokens: 1200,
        system: sys,
        messages: convo,
      });
      logged =
        `[system]\n${sys}\n\n` +
        convo.map((c) => `[${c.role}]\n${c.content}`).join("\n\n");
    } else {
      const prompt = [
        window.length > 1
          ? `以下は1つの会話（古い順・${window.length}通）です。`
          : "以下はメール1通です。",
        transcript,
        "",
        `質問: ${m(q)}`,
      ].join("\n");
      result = streamText({
        model: resolveModel(cfg),
        maxOutputTokens: 1200,
        system,
        prompt,
      });
      logged = `[system]\n${system}\n\n[prompt]\n${prompt}`;
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let acc = ""; // masked tokens, as received
        let sent = 0; // length of unmasked text already emitted
        const flush = (final: boolean) => {
          // マスクトークンが途中で切れている末尾は保留し、完成部分だけ復元して送る。
          let safeEnd = acc.length;
          if (!final) {
            const open = acc.lastIndexOf("[");
            if (open !== -1 && acc.indexOf("]", open) === -1) safeEnd = open;
          }
          const safe = acc.slice(0, safeEnd);
          const un = cfg.piiMask ? masker.unmask(safe) : safe;
          if (un.length > sent) {
            controller.enqueue(encoder.encode(un.slice(sent)));
            sent = un.length;
          }
        };
        try {
          for await (const chunk of result.textStream) {
            acc += chunk;
            flush(false);
          }
          flush(true);
          // ストリーム完了後に使用量と全文（復元済み）をログへ。
          const usage = await result.usage;
          const answer = cfg.piiMask ? masker.unmask(acc) : acc;
          logAiUsage(
            mode === "assist" ? "assist" : "ask",
            cfg.model,
            usage?.inputTokens,
            usage?.outputTokens,
            {
              prompt: logged,
              response: answer,
              maskAudit: cfg.piiMask
                ? auditOutgoing(mode === "assist" ? "assist" : "ask", masker, logged)
                : undefined,
            },
          );
        } catch (e) {
          controller.enqueue(
            encoder.encode(
              `\n[エラー: ${e instanceof Error ? e.message : "回答の生成に失敗しました"}]`,
            ),
          );
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    console.warn("[ask] AI失敗:", err instanceof Error ? err.message : err);
    return NextResponse.json(
      {
        error:
          "回答を作成できませんでした（AIの呼び出しに失敗）。時間をおいて再度お試しください。",
      },
      { status: 500 },
    );
  }
}
