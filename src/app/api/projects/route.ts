import { NextResponse } from "next/server";
import { generateObject } from "ai";
import { z } from "zod";
import { loadActiveAIConfig, resolveModel } from "@/lib/ai/model";
import {
  PROJECTS_SYSTEM,
  projectsContext,
  selfProfileBlock,
  langDirective,
} from "@/lib/ai/prompts";
import { PiiMasker, auditOutgoing } from "@/lib/ai/pii";
import { cachedList, cachedGet, cachedThread, logAiUsage } from "@/lib/db";
import { listAccounts, listIdentities } from "@/lib/email/accounts";
import { computeWaiting } from "@/lib/projects/waiting";
import {
  getProjectHub,
  saveProjectHub,
  listExcludedProjects,
  addExcludedProject,
  isProjectExcluded,
  getProjectsSettings,
  getSelfProfile,
} from "@/lib/store";
import type { Email, Project, ProjectHub } from "@/lib/types";

export const maxDuration = 60;

/**
 * Hub + how many projects are currently learned as "excluded" (for the reset UI)
 * + 誰待ちの強調しきい値（表示設定・docs/12）。どちらも返却時に付けるだけで保存はしない。
 */
async function withCount(hub: ProjectHub) {
  return {
    ...hub,
    excludedCount: (await listExcludedProjects()).length,
    stalledDays: (await getProjectsSettings()).stalledDays,
  };
}

/**
 * The user's standpoint for the accounts these threads came from. With several
 * addresses each profile is headed by its address, so roles aren't mixed up.
 */
async function profilesFor(keys: Set<string | undefined>): Promise<string> {
  const rows: { head: string; text: string }[] = [];
  for (const a of await listIdentities()) {
    const text = keys.has(a.key) ? (await getSelfProfile(a)).trim() : "";
    if (text) rows.push({ head: a.address ?? a.label, text });
  }
  if (new Set(rows.map((r) => r.text)).size <= 1) return rows[0]?.text ?? "";
  return rows.map((r) => `【${r.head} でのやりとり】\n${r.text}`).join("\n\n");
}

/**
 * 誰待ち（docs/12）を各案件に付与する。決定論・GET 時に算出し、保存はしない（pull型）。
 * 案件の anchor（最新メール）からスレッドをフォルダ横断で引き、最新メールの方向＋経過日数で
 * 判定する（computeWaiting）。キャッシュに無い等で判定できなければ waiting は付けない。
 */
async function withWaiting(hub: ProjectHub): Promise<ProjectHub> {
  const accounts = await listAccounts();
  const myAddrs = new Set(
    accounts
      .map((a) => a.address?.trim().toLowerCase())
      .filter((x): x is string => !!x),
  );
  const projects = hub.projects.map((p) => {
    const anchor = p.anchorId;
    if (!anchor) return { ...p, waiting: null };
    const slash = anchor.indexOf("/");
    if (slash <= 0) return { ...p, waiting: null }; // account 修飾が無い＝引けない
    const account = anchor.slice(0, slash);
    const id = anchor.slice(slash + 1);
    const email = cachedGet(account, id);
    const thread = email ? cachedThread(account, email.threadId) : [];
    const basis = thread.length ? thread : email ? [email] : [];
    return { ...p, waiting: computeWaiting(basis, myAddrs) };
  });
  return { ...hub, projects };
}

/** GET → the saved project hub (pull型: generated on demand, not per view). */
export async function GET() {
  return NextResponse.json(await withCount(await withWaiting(await getProjectHub())));
}

/**
 * DELETE ?id=... → この案件をハブから外し、除外として学習する（今後の生成でも弾く）。
 * 無関係な案件（OSS通知・無関係な営業）を「関係ない」と1クリックで片付ける用。
 */
export async function DELETE(req: Request) {
  const id = new URL(req.url).searchParams.get("id");
  if (!id)
    return NextResponse.json({ error: "id が必要です" }, { status: 400 });
  const hub = await getProjectHub();
  const target = hub.projects.find((p) => p.id === id);
  if (!target) return NextResponse.json(await withCount(hub)); // 既に無い＝冪等
  await addExcludedProject({ name: target.name, parties: target.parties });
  const next: ProjectHub = {
    ...hub,
    projects: hub.projects.filter((p) => p.id !== id),
  };
  await saveProjectHub(next);
  return NextResponse.json(await withCount(next));
}

const schema = z.object({
  projects: z.array(
    z.object({
      name: z.string().describe("案件名（簡潔に）"),
      tag: z.string().describe("区分・カテゴリ（短く）").optional(),
      parties: z
        .array(
          z.object({
            org: z.string().describe("相手先の会社・組織名"),
            person: z.string().describe("担当者名").optional(),
          }),
        )
        .describe("相手先（複数可）"),
      status: z.enum(["進行中", "要確認", "完了"]),
      statusLabel: z.string().describe("進捗の一言（例: NDA締結・提案準備）"),
      pct: z.number().min(0).max(100).describe("進捗率の推定"),
      priority: z.enum(["高", "中", "低"]),
      due: z
        .string()
        .describe("期限・次の予定（あれば。例: 打合せ 7/30 10:00）")
        .optional(),
      next: z.string().describe("次アクション（具体的に）"),
      memo: z.string().describe("備考（推定である旨など）").optional(),
      sources: z
        .array(z.number().int())
        .describe("根拠にしたスレッド番号（一覧の先頭の数字・複数可）")
        .optional(),
    }),
  ),
});

/**
 * POST → regenerate the hub from recent local mail. Reads the SQLite cache
 * (never the provider directly), masks structured PII before the AI call, and
 * saves the result to `.data/projects.json` (実データは端末外に出さない).
 */
export async function POST(req: Request) {
  // Body is optional ({ locale }); tolerate an empty/absent body.
  const locale = await req
    .json()
    .then((b) => (b as { locale?: string })?.locale)
    .catch(() => undefined);
  const cfg = await loadActiveAIConfig();
  if (!cfg.configured) {
    return NextResponse.json(
      { error: "AIキーが未設定です（接続設定から設定してください）" },
      { status: 400 },
    );
  }

  // 1) Gather candidate threads from the cache (inbox + archive), newest message
  //    per conversation. A busy inbox is mostly newsletters/notifications, so we
  //    RANK by conversation depth + attachments (real work = back-and-forth /
  //    files) before recency, then take the top 60 within ~60 days. This keeps
  //    the AI focused on actual projects instead of one-off blasts.
  const accounts = (await listAccounts()).map((a) => a.key);
  const pool: Email[] = [
    ...cachedList(accounts, "inbox", 800),
    ...cachedList(accounts, "archived", 400),
  ];
  const count = new Map<string, number>();
  const byThread = new Map<string, Email>();
  for (const e of pool) {
    count.set(e.threadId, (count.get(e.threadId) ?? 0) + 1);
    const cur = byThread.get(e.threadId);
    if (!cur || +new Date(e.date) > +new Date(cur.date))
      byThread.set(e.threadId, e);
  }
  const since = Date.now() - 60 * 864e5;
  const threads = [...byThread.values()]
    .filter((e) => +new Date(e.date) >= since)
    .map((e) => ({
      e,
      score: (count.get(e.threadId) ?? 1) * 10 + (e.hasAttachment ? 6 : 0),
    }))
    .sort(
      (a, b) => b.score - a.score || +new Date(b.e.date) - +new Date(a.e.date),
    )
    .slice(0, 60)
    .map((x) => x.e)
    .sort((a, b) => +new Date(b.date) - +new Date(a.date));

  if (!threads.length) {
    return NextResponse.json(
      { error: "対象メールが見つかりませんでした（キャッシュが空の可能性）" },
      { status: 400 },
    );
  }

  try {
    // Structured PII (mail/phone) masked before the AI call, restored on output.
    // NOTE: 人名・社名はデモでは素通り（NERは60スレッドで重いため）。本番運用では
    // nerMask 相当の適用を検討する。
    const masker = new PiiMasker();
    const rows = threads.map((e) => ({
      date: e.date,
      from: `${e.from.name ?? ""} <${cfg.piiMask ? masker.mask(e.from.email) : e.from.email}>`.trim(),
      subject: cfg.piiMask ? masker.mask(e.subject) : e.subject,
      snippet: cfg.piiMask ? masker.mask(e.snippet) : e.snippet,
    }));
    // 除外学習: プロンプトにも「出さない」ヒントを入れつつ（節約）、生成後にも
    // post-filter で確実に弾く（LLMが指示を無視しても漏れないように）。
    const excluded = await listExcludedProjects();
    // 自分が誰かを先に渡す。無いと自社を「相手先」に数えたり、次アクションの
    // 主語（自分がやるのか相手待ちか）を取り違えたりする。
    const selfProfile = await profilesFor(new Set(threads.map((e) => e.account)));
    const prompt = [
      selfProfileBlock(cfg.piiMask ? masker.mask(selfProfile) : selfProfile),
      projectsContext(
        rows,
        excluded.map((e) => e.label),
      ),
    ]
      .filter(Boolean)
      .join("\n\n");

    const system = PROJECTS_SYSTEM + langDirective(locale);
    const { object, usage } = await generateObject({
      model: resolveModel(cfg),
      maxOutputTokens: 4000,
      schema,
      system,
      prompt,
    });

    const logged = `[system]\n${system}\n\n[prompt]\n${prompt}`;
    logAiUsage("projects", cfg.model, usage?.inputTokens, usage?.outputTokens, {
      prompt: logged,
      response: JSON.stringify(object, null, 2),
      maskAudit: cfg.piiMask
        ? auditOutgoing("projects", masker, logged)
        : undefined,
    });

    // Restore any masked tokens the model echoed back, then materialize.
    const un = (s?: string) => (s ? masker.unmask(s) : s);
    const generatedAt = new Date().toISOString();
    // Map the AI's 1-based thread numbers → the latest source email's id, so a
    // row can jump straight to the most recent mail of that project.
    const anchorOf = (sources?: number[]): string | undefined => {
      const cands = (sources ?? []).map((n) => threads[n - 1]).filter(Boolean);
      if (!cands.length) return undefined;
      const latest = cands.reduce((a, b) =>
        +new Date(b.date) > +new Date(a.date) ? b : a,
      );
      return latest.account ? `${latest.account}/${latest.id}` : latest.id;
    };
    const projects: Project[] = object.projects.map((p, i) => ({
      id: String(i),
      name: un(p.name) ?? "",
      tag: un(p.tag),
      parties: p.parties.map((pt) => ({
        org: un(pt.org) ?? "",
        person: un(pt.person),
      })),
      status: p.status,
      statusLabel: un(p.statusLabel) ?? "",
      pct: Math.max(0, Math.min(100, Math.round(p.pct))),
      priority: p.priority,
      due: un(p.due),
      next: un(p.next) ?? "",
      memo: un(p.memo),
      updated: generatedAt,
      anchorId: anchorOf(p.sources),
    }));

    // 学習済みの除外を確実に反映（生成後フィルタ）。除外した案件・相手先は出さない。
    const kept = projects.filter((p) => !isProjectExcluded(p, excluded));
    const hub: ProjectHub = { projects: kept, generatedAt };
    await saveProjectHub(hub); // 保存は waiting 抜き（pull型・算出は返却時のみ）
    return NextResponse.json(await withCount(await withWaiting(hub)));
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "生成に失敗しました" },
      { status: 500 },
    );
  }
}
