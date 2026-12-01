import { NextResponse } from "next/server";
import { streamObject } from "ai";
import { z } from "zod";
import { loadActiveAIConfig, resolveModel } from "@/lib/ai/model";
import { COMPOSE_SYSTEM, composeContext, writingNoteBlock } from "@/lib/ai/prompts";
import {
  getReplySignature,
  getWritingNote,
  getTeamRulesSettings,
} from "@/lib/store";
import { readTeamRules } from "@/lib/integrations/team-rules";
import { logAiUsage } from "@/lib/db";
import { PiiMasker, auditOutgoing } from "@/lib/ai/pii";

export const maxDuration = 60;

// 新規メールは件名も作る（返信と違い Re: が無い）。
const draftSchema = z.object({
  subject: z.string(),
  body: z.string(),
});

type ComposeRequest = {
  /** ユーザーが書いた要件メモ。 */
  brief: string;
  /** 送信元アカウント（署名の取得に使う）。 */
  account?: string;
  /** 宛先の表示名（分かれば宛名に使う）。 */
  toNames?: string[];
};

type DraftSnapshot = {
  subject?: string;
  body?: string;
  done?: boolean;
  ai?: boolean;
  error?: string;
};

function ndjsonOnce(obj: DraftSnapshot): Response {
  return new Response(JSON.stringify(obj) + "\n", {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export async function POST(req: Request) {
  const { brief, account, toNames } = (await req.json()) as ComposeRequest;
  if (!brief?.trim()) {
    return NextResponse.json({ error: "brief is empty" }, { status: 400 });
  }
  const cfg = await loadActiveAIConfig();

  // AI未設定でも壊れないよう、要件メモをそのまま本文にした単発フォールバック。
  if (!cfg.configured) {
    return ndjsonOnce({
      subject: "",
      body: `${brief.trim()}\n\n（AIキーを設定すると、要件から件名と本文を自動生成します。）`,
      done: true,
      ai: false,
    });
  }

  try {
    // 構造化PIIはローカルでトークン化してから送り、下書き中のトークンは端末側で原文に
    // 戻す（返信ルートと同方針・可逆なので品質を落とさない）。
    const masker = new PiiMasker();
    const nerOn = cfg.piiMask && cfg.nerMask;
    const signature = await getReplySignature(account ?? "");
    const names = (toNames ?? []).map((n) => n.trim()).filter(Boolean);

    if (nerOn) {
      await masker.learnEntities([brief, ...names]);
    }
    const pBrief = cfg.piiMask ? masker.mask(brief) : brief;
    const pNames = names.map((n) => (nerOn ? masker.maskName(n) ?? n : n));
    const pSignature = nerOn && signature ? masker.mask(signature) : signature;

    const writingNote = await getWritingNote();
    const teamRules = await readTeamRules(await getTeamRulesSettings());
    const prompt = [
      composeContext(pBrief, pNames),
      pSignature
        ? `名乗り・署名は次を【そのまま】使ってください（これ以外の会社名・部署・住所・電話番号・メールアドレスを足さない）:\n${pSignature}`
        : "署名は氏名のみにしてください。会社名・住所・電話番号・メールアドレス等は設定されていないので、創作せず書かないでください。",
      writingNoteBlock(writingNote, teamRules),
    ]
      .filter(Boolean)
      .join("\n\n");

    const result = streamObject({
      model: resolveModel(cfg),
      maxOutputTokens: 2000,
      schema: draftSchema,
      system: COMPOSE_SYSTEM,
      prompt,
    });
    const logged = `[system]\n${COMPOSE_SYSTEM}\n\n[prompt]\n${prompt}`;

    // マスクトークンが途中で切れている末尾は保留し、完成部分だけ復元して流す。
    const safeUnmask = (s: string | undefined, final: boolean): string => {
      if (!s) return "";
      let end = s.length;
      if (!final) {
        const open = s.lastIndexOf("[");
        if (open !== -1 && s.indexOf("]", open) === -1) end = open;
      }
      const safe = s.slice(0, end);
      return cfg.piiMask ? masker.unmask(safe) : safe;
    };

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (o: DraftSnapshot) =>
          controller.enqueue(encoder.encode(JSON.stringify(o) + "\n"));
        try {
          for await (const partial of result.partialObjectStream) {
            send({
              subject: safeUnmask(partial.subject, false),
              body: safeUnmask(partial.body, false),
              done: false,
            });
          }
          const object = await result.object;
          const subject = cfg.piiMask ? masker.unmask(object.subject) : object.subject;
          const body = cfg.piiMask ? masker.unmask(object.body) : object.body;
          send({ subject, body, done: true, ai: true });
          const usage = await result.usage;
          logAiUsage("compose", cfg.model, usage?.inputTokens, usage?.outputTokens, {
            prompt: logged,
            response: JSON.stringify({ subject, body }, null, 2),
            maskAudit: cfg.piiMask ? auditOutgoing("compose", masker, logged) : undefined,
          });
        } catch (e) {
          send({ error: e instanceof Error ? e.message : "generation failed" });
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "application/x-ndjson; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "generation failed" },
      { status: 500 },
    );
  }
}
