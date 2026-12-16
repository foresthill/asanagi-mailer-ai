import { NextResponse } from "next/server";
import { generateObject } from "ai";
import { z } from "zod";
import { loadActiveAIConfig, resolveModel } from "@/lib/ai/model";
import { SWEEP_SYSTEM, profileBlock, langDirective } from "@/lib/ai/prompts";
import { PiiMasker, auditOutgoing } from "@/lib/ai/pii";
import { logAiUsage } from "@/lib/db";
import {
  getAISettings,
  getJudgmentProfile,
  getSweptIds,
  guessFromSignals,
  guessSweepAction,
  listSafeSenders,
  listSignals,
  listSweepActions,
  reconcileSweepActionsWithSafe,
} from "@/lib/store";
import { heuristicImportance } from "@/lib/importance";
import { isJevEnabled, jevSweep } from "@/lib/ai/jev";
import type { Email } from "@/lib/types";

export const maxDuration = 60;

export type SweepAction = "keep" | "archive" | "trash";

export interface SweepItem {
  id: string;
  /** Display fields echoed back so the dialog never has to re-join by id. */
  subject: string;
  fromName?: string;
  fromEmail: string;
  action: SweepAction;
  reason: string;
  source: "learned" | "heuristic" | "ai";
  /** 0–1 判定の確信度（確信度でさばく用）。learned=1、Jev=実値、
   *  heuristic / LLMフォールバックは未提供（undefined=要判断扱い）。 */
  confidence?: number;
}

const schema = z.object({
  items: z.array(
    z.object({
      index: z.number(),
      action: z.enum(["keep", "archive", "trash"]),
      reason: z.string(),
    }),
  ),
});

/**
 * 朝の一掃: 受信箱のメールを「差出人・件名・プレビューだけ」で安価に
 * 一括判定し、archive / trash 推奨リストを返す（本文は送らない＝コスト減
 * ＆プライバシー減）。学習済みシグナルがある送信者はAIを呼ばず即断。
 * 迷ったら keep（誤って人のメールを片付けない）。
 */
/** Free keyword fallback row (no AI cost). */
/** Display fields echoed to the dialog (real, unmasked — for the user's eyes). */
function disp(e: Email) {
  return { subject: e.subject, fromName: e.from.name, fromEmail: e.from.email };
}

// 自動アーカイブ撤去（ユーザー方針 2026-12-16）: 朝の一凪は archive を一切「提案」
// しない。既存の学習ルール・AI・簡易判定のどれが archive を出しても、返す直前に
// ここで keep へ倒す。これで過去に溜まった archive ルール（送信者単位の汚染）も
// 無力化され、「重要な相手が勝手に受信トレイから消える」が根絶される。残すのは
// 迷惑メール(trash)の提案のみ。重要な人は color Rules で目立たせる。
function noAutoArchive(items: SweepItem[]): SweepItem[] {
  return items.map((it) =>
    it.action === "archive"
      ? { ...it, action: "keep" as const, reason: "受信トレイに残す" }
      : it,
  );
}

function heuristicItem(e: Email): SweepItem {
  const imp = heuristicImportance(e);
  return {
    id: e.id,
    ...disp(e),
    action: imp === "low" ? "archive" : "keep",
    reason: imp === "low" ? "簡易判定: 低" : "簡易判定",
    source: "heuristic",
  };
}

/** 朝の一凪が見る時間窓。これより古い受信メールは対象外（＝毎回「残す」を
 *  捌き直さなくて済む／AIコストも下がる）。古い分は受信箱の「選択」で一括処理。 */
const SWEEP_WINDOW_MS = 36 * 3600 * 1000; // ≒「昨日〜今日」

export async function POST(req: Request) {
  const { emails, locale } = (await req.json()) as {
    emails: Email[];
    locale?: string;
  };
  if (!emails?.length) return NextResponse.json({ items: [] });

  // 直近の新着だけを対象に（古い既読/保留メールを毎回蒸し返さない）。
  const cutoff = Date.now() - SWEEP_WINDOW_MS;
  const recent = emails.filter((e) => {
    const t = +new Date(e.date);
    return Number.isNaN(t) || t >= cutoff;
  });
  // 判断済み（前回さばいた）メールは除外 — 再判定しない＝再提示しない＆コスト減。
  const swept = await getSweptIds();
  const fresh = recent.filter((e) => !swept.has(e.id));
  if (!fresh.length) return NextResponse.json({ items: [], allReviewed: true });

  const signals = await listSignals();
  // 既存の汚染を自己修復: safe-sender を対象にした学習ルール（旧コードや、保護前に
  // 憶えた archive ルール）を毎回ここで purge する。allow-list を学習ルールより
  // 常に優先させ、「重要な相手が繰り返し消える」を手動削除なしで断つ。
  await reconcileSweepActionsWithSafe();
  // 過去に実際に選んだ処分（archive / trash）。無い送信者だけ archive を既定に。
  const sweepActions = await listSweepActions();
  // セーフ送信者（「問題無し」で学習した相手）は朝の一凪で絶対に片付けない。
  // ＝ユーザーの明示的な allow-list。これが無いと「1人をアーカイブ→会社ドメイン
  // 全体を学習」等で重要な相手が受信トレイから消える事故が起きていた（実害あり）。
  const safe = await listSafeSenders();
  const isSafe = (email: string): boolean => {
    const domain = email.includes("@") ? email.split("@")[1] : "";
    return safe.senders.has(email) || (!!domain && safe.domains.has(domain));
  };
  const items: SweepItem[] = [];
  const undecided: Email[] = [];

  for (const e of fresh.slice(0, 100)) {
    if (isSafe(e.from.email)) {
      // セーフ送信者 → 判定・AI にかけず keep 固定（archive/trash 候補にしない）。
      items.push({
        id: e.id,
        ...disp(e),
        action: "keep",
        reason: "セーフ送信者（仕分け対象外）",
        source: "learned",
        confidence: 1,
      });
      continue;
    }
    const learned = guessFromSignals(e.from.email, signals);
    if (learned === "low") {
      // 実際に選んだ処分があればそれに従う。無ければ既定は keep（受信トレイに残す）。
      // 以前は ?? "archive" で、処分未学習の「重要度低」送信者を既定アーカイブして
      // いたが、重要な相手まで受信トレイから消す事故の一因だった。低＝「消す」では
      // なく「優先度が低いだけ」なので、明示的な archive/trash が無い限り残す。
      const act = guessSweepAction(e.from.email, sweepActions) ?? "keep";
      items.push({
        id: e.id,
        ...disp(e),
        action: act,
        reason:
          act === "trash"
            ? "学習済み: ゴミ箱"
            : act === "archive"
              ? "学習済み: アーカイブ"
              : "重要度低（受信トレイに残す）",
        source: "learned",
        confidence: 1,
      });
    } else if (learned) {
      items.push({
        id: e.id,
        ...disp(e),
        action: "keep",
        reason: "学習済みの相手",
        source: "learned",
        confidence: 1,
      });
    } else {
      undecided.push(e);
    }
  }

  const cfg = await loadActiveAIConfig();
  const ai = await getAISettings();

  // Jev（System One）: 未判定分を Jev で処分判定（高速・安価・型付き）。1メール=1コール
  // なので控えめな並列で回す。失敗時は下の LLM / 簡易判定にフォールバック。
  if (undecided.length > 0 && isJevEnabled(ai)) {
    try {
      const masker = new PiiMasker();
      const mask = (s?: string) =>
        cfg.piiMask && s ? masker.mask(s) : (s ?? "");
      const done: SweepItem[] = [];
      for (let i = 0; i < undecided.length; i += 8) {
        const chunk = undecided.slice(i, i + 8);
        const rs = await Promise.all(
          chunk.map(async (e) => {
            const r = await jevSweep(ai, {
              subject: mask(e.subject),
              from: `${mask(e.from.name ?? "")} <${mask(e.from.email)}>`.trim(),
              body: mask(e.snippet),
            });
            return { e, r };
          }),
        );
        for (const { e, r } of rs) {
          done.push({
            id: e.id,
            ...disp(e),
            action: r.disposition,
            reason: `Jev・確信度 ${Math.round(r.confidence * 100)}%`,
            source: "ai",
            confidence: r.confidence,
          });
        }
      }
      items.push(...done);
      logAiUsage("sweep", "jev", undefined, undefined, {
        prompt: `[jev systemOne] ${undecided.length} items (disposition + importance)`,
        response: "(per-item typed answers)",
      });
      return NextResponse.json({ items: noAutoArchive(items), ai: true });
    } catch (err) {
      console.warn(
        "[sweep] Jev フォールバック:",
        err instanceof Error ? err.message : err,
      );
      // fall through to LLM / heuristic below
    }
  }

  if (!cfg.configured || undecided.length === 0) {
    // No AI key → keyword heuristic only (free).
    for (const e of undecided) items.push(heuristicItem(e));
    return NextResponse.json({ items: noAutoArchive(items), ai: cfg.configured });
  }

  try {
    // One batched call for everything unknown — from/subject/preview only.
    const masker = new PiiMasker();
    if (cfg.piiMask && cfg.nerMask) {
      await masker.learnEntities(
        undecided.flatMap((e) => [e.from.name, e.subject, e.snippet]),
      );
    }
    const lines = undecided.map((e, i) => {
      // Address always masked; the display name only when NER learned it as a
      // person/company (mask() is a no-op otherwise, so triage keeps the name).
      const fromName = cfg.piiMask
        ? masker.mask(e.from.name ?? "")
        : (e.from.name ?? "");
      const fromEmail = cfg.piiMask ? masker.mask(e.from.email) : e.from.email;
      const from = `${fromName} <${fromEmail}>`.trim();
      const subject = cfg.piiMask ? masker.mask(e.subject) : e.subject;
      const preview = (cfg.piiMask ? masker.mask(e.snippet) : e.snippet).slice(
        0,
        140,
      );
      return `${i}. From: ${from}\n   件名: ${subject}\n   冒頭: ${preview}`;
    });
    const prompt = [
      `以下の${undecided.length}通について、index ごとに action と reason を返してください。`,
      profileBlock(await getJudgmentProfile()),
      "",
      ...lines,
    ].join("\n");
    const system = SWEEP_SYSTEM + langDirective(locale);
    const { object, usage } = await generateObject({
      // 朝の一凪は安価な判定用モデルで（未設定ならメインと同じ）。
      model: resolveModel({ ...cfg, model: cfg.judgmentModel }),
      // Explicit output budget: without it some providers reserve the model max
      // (64k) and fail the affordability check when credits run low.
      maxOutputTokens: 4000,
      schema,
      system,
      prompt,
    });
    const logged = `[system]\n${system}\n\n[prompt]\n${prompt}`;
    logAiUsage(
      "sweep",
      cfg.judgmentModel,
      usage?.inputTokens,
      usage?.outputTokens,
      {
        prompt: logged,
        response: JSON.stringify(object.items, null, 2),
        maskAudit: cfg.piiMask
          ? auditOutgoing("sweep", masker, logged)
          : undefined,
      },
    );

    const byIndex = new Map(object.items.map((r) => [r.index, r]));
    undecided.forEach((e, i) => {
      const r = byIndex.get(i);
      items.push({
        id: e.id,
        ...disp(e),
        action: r?.action ?? "keep", // 返答漏れは keep に倒す
        reason: masker.unmask(r?.reason ?? ""),
        source: "ai",
      });
    });
    return NextResponse.json({ items: noAutoArchive(items), ai: true });
  } catch (err) {
    // AI失敗（クレジット切れ等）でも止めない: 無料のキーワード判定で続行する。
    // 全体を500で落とすと「朝の一掃」自体が使えなくなるため。
    // 技術的な詳細（トークン数・課金URL等）はサーバログにだけ出し、UIには
    // 簡潔なメッセージだけ返す。
    console.warn(
      "[sweep] AI判定フォールバック:",
      err instanceof Error ? err.message : err,
    );
    for (const e of undecided) items.push(heuristicItem(e));
    return NextResponse.json({
      items: noAutoArchive(items),
      ai: false,
      warning: "AI判定は使えませんでした。簡易判定（無料）で表示しています。",
    });
  }
}
