import type { Email, ImportanceSignal } from "@/lib/types";
import type { PiiMasker } from "./pii";

function formatAddr(a: { name?: string; email: string }): string {
  return a.name ? `${a.name} <${a.email}>` : a.email;
}

/** UI-language names for the output-language directive (user-facing AI output). */
const LANG_NAME: Record<string, string> = {
  ja: "日本語",
  en: "English",
  fr: "français",
  zh: "简体中文",
};

/**
 * Strong output-language directive appended to user-facing generation prompts
 * (digest / search-digest / projects / importance reason / sweep reason). These
 * are read by the USER, so they must follow the UI locale — not the language of
 * the source mail. (Reply/subject drafting is different: it matches the
 * correspondent's language and is handled in REPLY_SYSTEM/SUBJECT_SYSTEM.)
 * Falls back to Japanese for an unknown/absent locale.
 */
export function langDirective(locale?: string): string {
  const name = LANG_NAME[locale ?? "ja"] ?? LANG_NAME.ja;
  return `\n\n## 出力言語（最優先）\nユーザーの表示言語は ${name} です。要約・説明・理由など、ユーザーに見せる文章は必ず ${name} で書いてください。ただしマスクトークン（[NAME_1] や [EMAIL_2] 等）・固有名詞・原文引用はそのまま残します。`;
}

// 返信ドラフト・レビュー・提案では、元メールは「文脈」として渡す。長文メルマガ等を
// 丸ごと入れるとプロンプトが肥大し、AIの初動（prefill＝最初のトークンが返るまでの時間
// ＝あの「数秒の無」）が延びる。返信に必要な要旨は冒頭に集まるので上限で切る（履歴と
// 同方針）。通常の実メールは数百〜2千字程度なので大半は無変化で、肥大ケースだけ速くなる。
const EMAIL_BODY_CAP = 2500;

/** Render an email into a compact context block for the model. */
export function emailContext(email: Email): string {
  const body = email.body.trim();
  const capped =
    body.length > EMAIL_BODY_CAP
      ? `${body.slice(0, EMAIL_BODY_CAP)}\n…（長いため以下省略）`
      : body;
  return [
    `From: ${formatAddr(email.from)}`,
    `To: ${email.to.map(formatAddr).join(", ")}`,
    `Date: ${email.date}`,
    `Subject: ${email.subject}`,
    "",
    capped,
  ].join("\n");
}

/**
 * Conversation history block for reply drafting: recent messages oldest
 * first, bodies truncated so a long thread can't blow up the prompt.
 */
export function historyContext(
  history: Email[],
  excludeId?: string,
  max = 6,
): string {
  const items = history.filter((m) => m.id !== excludeId).slice(-max);
  if (!items.length) return "";
  return items
    .map((m) => {
      const who = m.state === "sent" ? "自分" : formatAddr(m.from);
      const body = m.body.trim().replace(/\n{3,}/g, "\n\n");
      const clipped =
        body.length > 500 ? `${body.slice(0, 500)}…（以下略）` : body;
      return [`▼ ${who}（${m.date}）`, clipped].join("\n");
    })
    .join("\n\n");
}

export const REPLY_SYSTEM = `あなたはプロのメールアシスタントです。受信したメールに対する返信の下書きを作成します。

ルール:
- 受信メールと同じ言語で書く（日本語のメールには日本語で返信）。
- 件名（subject）と本文（body）を返す。件名は通常 "Re: 元の件名"。
- 本文は自然で簡潔、礼儀正しく、要点を押さえる。冗長な定型文は避ける。
- 【日本語で書く場合は、日本のビジネスメールの構成順に従う（欧米式にしない）】
  1. 宛名: 相手の会社名・部署・「○○様」を本文の冒頭に置く（挨拶より先）。
  2. 挨拶: 「いつもお世話になっております。」等。宛名の後に書く。
  3. 名乗り: 挨拶の後に簡単な名乗りを入れる（指定署名に会社名があればそれを使う。無ければ氏名のみ。会社名・部署を創作しない）。
  4. 本文: 用件。
  5. 結び: 「今後ともよろしくお願いいたします。」等。本文はここで終える。
  6. 署名ブロック（末尾の会社名・部署・住所・電話番号・メールアドレス・氏名の列挙）は自分で書かない。アプリが設定済みの署名を自動で付ける。
  ※挨拶を宛名より前に書くのは欧米式なので避ける。
- 「これまでのやりとり」がある場合は文脈を踏まえる（決まった日程・合意事項・未解決の論点を尊重し、既に答えた質問を蒸し返さない）。
- 元メールの引用（">"付きの再掲）は本文に含めない。引用はアプリが本文の下に自動で付与する。
- 不明な事実は創作しない。日付・金額・固有名詞を勝手に作らない。相手の会社名・担当者名が不明なら、推測で作らず一般的な宛名（「ご担当者様」等）にする。
- 【最重要】末尾の署名ブロックを自分で書かない（アプリが付ける）。特に、相手（受信メール）や「これまでのやりとり」に出てくる他人の署名・会社名・部署・肩書き・氏名を、自分の署名として写してはいけない。自分の氏名を勝手にローマ字化・別名化しない。
- マスクトークン（[PHONE_2]・[EMAIL_1]・[NAME_3] 等の角括弧付きプレースホルダ）や空のプレースホルダ（[あなたの名前] 等）を本文にそのまま残さない。対応する実データが無ければ、その行ごと書かない。`;

/**
 * Fix the message PERSPECTIVE (who is writing, to whom) — the single most
 * dangerous place to get wrong: if the model infers perspective from the target
 * message it will impersonate the OTHER party (e.g. draft the recipient's reply,
 * signed as them). Sending that = a real incident. So we pin the writer to the
 * account owner and add a hard "never impersonate the counterparty" guard.
 *
 * Two modes:
 * - "reply": the target is a message FROM the other party → reply as the owner.
 * - "followup": the target is the owner's OWN sent mail with no reply yet →
 *   this is NOT a reply (there is nothing to reply to); it's an additional
 *   message / reminder to the same recipients, written as the owner. Framing it
 *   as a "reply" is what makes the model hallucinate the recipient's response.
 *
 * @param selfName        the account owner's display name (the ONLY valid signer)
 * @param counterpartyName who we are writing TO (the forbidden identity to sign as)
 * @param mode            "reply" (default) or "followup"
 * @param signature       user-authored 名乗り/署名 (per-account); refines the sign-off
 */
export function replyPerspective(opts: {
  selfName?: string;
  counterpartyName?: string;
  mode?: "reply" | "followup";
  signature?: string;
  /** 同報者（Cc 等）の表示名（マスク済み）。宛名ではなく「参考」の相手。 */
  others?: string[];
}): string {
  const name = opts.selfName?.trim();
  const other = opts.counterpartyName?.trim();
  const sig = opts.signature?.trim();
  const others = (opts.others ?? []).map((s) => s.trim()).filter(Boolean);
  const me = name ? `「${name}」本人` : "このメールアカウントの持ち主本人";

  // 登場人物ロスター: まず役割を表で固定する。複数宛先（To 複数＋Cc）のスレッドで、
  // 弱いモデル（例: ollama qwen2.5:14b）が「誰が誰か／自分は誰か」を取り違えるのを防ぐ。
  // 名前はすべて呼び出し側でマスク済みの値（local-first を維持）。
  const lines = ["", "## 登場人物（役割を混同しないこと）"];
  lines.push(`- あなた（この返信の送信者・署名する人）= ${name ?? "このアカウント本人"}`);
  if (opts.mode === "followup") {
    lines.push(`- 連絡先（本文の宛名にする相手）= ${other ?? "元メールの宛先"}`);
  } else {
    lines.push(`- 返信の宛先（本文の宛名にする主たる相手）= ${other ?? "元メールの差出人"}`);
  }
  if (others.length) {
    lines.push(`- 同報（Cc 等・参考。本文の宛名にはしない）= ${others.join("、")}`);
  }
  lines.push(
    "本文は上の「宛名にする相手」に向けて書き、あなたの立場・署名は「あなた」。同報者や相手になりすまさない。",
  );

  lines.push("", "## あなた（送信者）について");

  if (opts.mode === "followup") {
    lines.push(
      `あなたは${me}です。下の「元メール」は、あなたが既に送信したもので、相手からの返信はまだありません。`,
      `これは「返信」ではありません。同じ宛先（${other ? `「${other}」` : "元メールの宛先"}）への、あなたからの追加連絡（フォローアップ／リマインド）です。`,
      `宛名は相手、差出人・署名はあなた自身（${name ?? "アカウント本人"}）。相手の受領返事や相手の発言を代筆してはいけません。`,
    );
  } else {
    lines.push(
      `あなたは${me}として、このスレッドの相手（あなた以外の参加者${other ? `＝「${other}」` : ""}）に返信します。宛名は相手、署名はあなた自身です。`,
    );
  }

  // Hard guard — belt-and-suspenders against identity flip (the incident case).
  lines.push(
    `【厳守】あなたは相手（${other ?? "宛先の人物"}）になりすましてはいけません。相手の氏名・会社を名乗らず、相手からのメールを代筆せず、署名は必ず「${name ?? "あなた自身"}」にしてください。`,
  );

  // 署名ブロックは【書かせない】。アプリが設定済みの署名を本文末尾に自動付与する
  // （引用と同じ方式）。弱いモデルは「正しい署名を書け」は守れないが、「書くな・
  // アプリが付ける」という単純な省略は守れる（引用を含めない指示が守られている実績）。
  if (sig) {
    lines.push(
      `名乗り（挨拶の後に1行だけ）は「${sig}」を使ってください。`,
      "末尾の署名ブロック（会社名・部署・住所・電話番号・メールアドレス・氏名の列挙）は自分で書かないでください。本文は結びの挨拶（例:「今後ともよろしくお願いいたします。」）で終える。署名はアプリが自動で付けます。",
    );
  } else {
    lines.push(
      "末尾の署名ブロックは書かないでください（アプリが付けます）。本文は結びの挨拶で終える。名乗りを入れる場合は氏名のみにし、会社名・部署・連絡先は創作しないでください。",
    );
  }
  return lines.join("\n");
}

/**
 * 署名から「名乗り用の見出し行」だけを取り出す（会社名＋氏名など、連絡先行を除く）。
 * 本文中の名乗りに使う。電話番号・メール・URL・住所っぽい行は落とす（AIに連絡先を
 * 渡さないため）。署名ブロック自体はアプリがコードで末尾に付与する。
 */
export function signatureNameHint(sig: string): string {
  const lines = sig
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .filter(
      (l) =>
        !/[@]|TEL|Tel|FAX|Fax|電話|携帯|https?:\/\/|〒|\d{2,4}-\d{2,4}-\d{3,4}/.test(l),
    );
  return lines.slice(0, 2).join(" ");
}

export const PROJECTS_SYSTEM = `あなたは、業務メールの履歴から「進行中の案件（プロジェクト）」を抽出して整理するアシスタントです。
与えられたスレッド要約（差出人・件名・冒頭）だけを根拠に、アクティブな案件を洗い出します。

抽出ルール:
- 1案件 = 1つの取引・提案・実証・納品など、継続したまとまり。関連スレッドは1案件にまとめる。
- 宣伝メール・メルマガ・通知・請求書の自動配信は案件にしない（人と進めている仕事だけ）。
- 各案件について、相手先（会社・担当）、進捗（一言＋0-100%の推定）、優先度（高/中/低）、
  次アクション（具体的に）、必要なら期限、備考を出す。
- 状態は「進行中」（動いている）/「要確認」（案件化するか精査が要る）/「完了」。
- 根拠が薄い項目は断定せず、推定である旨を statusLabel/memo に控えめに示す。
- 事実を創作しない。件名・要約に無い固有名詞や数値を作らない。
- 出力は指定された言語で書く。10〜15件程度に厳選する（重要・活発なものを優先）。
- 各案件で根拠にしたスレッドの番号（下の一覧の先頭の数字）を sources に入れる
  （最新メールへ飛べるようにするため。複数可）。`;

/** Compact, masked thread summaries for the projects prompt (subject + snippet
 *  + masked sender/date). One line per thread — bodies are NOT sent whole. */
export function projectsContext(
  threads: { date: string; from: string; subject: string; snippet: string }[],
  excludedLabels: string[] = [],
): string {
  const parts = [
    "## スレッド要約（新しい順）",
    ...threads.map(
      (t, i) =>
        `${i + 1}. [${t.date.slice(0, 10)}] From: ${t.from}\n   件名: ${t.subject}\n   冒頭: ${t.snippet.slice(0, 160)}`,
    ),
  ];
  if (excludedLabels.length > 0) {
    parts.push(
      "",
      "## 除外指定（ユーザーが「案件ではない」と判断済み。抽出しないこと）",
      ...excludedLabels.map((l) => `- ${l}`),
    );
  }
  return parts.join("\n");
}

export const COMPOSE_SYSTEM = `あなたはプロのメールアシスタントです。ユーザーが書いた「要件メモ」から、新規メールの件名と本文を作成します。

ルール:
- 要件メモと同じ言語で書く（日本語の要件には日本語で）。
- 件名（subject）と本文（body）を返す。新規メールなので件名も必ず作る（簡潔・内容を端的に。誇張や余計な記号は避ける）。
- 【日本語なら日本のビジネスメールの構成順に従う（欧米式にしない）】
  1. 宛名: 宛先が分かれば「○○様」を冒頭に（挨拶より先）。不明なら「ご担当者様」。
  2. 挨拶: 「いつもお世話になっております。」等（宛名の後）。
  3. 名乗り: 挨拶の後に簡単な名乗り（指定署名に会社名があればそれ、無ければ氏名のみ。会社名を創作しない）。
  4. 本文: 要件メモの内容を自然な依頼/連絡文にする。
  5. 結び: 「よろしくお願いいたします。」等。本文はここで終える。
  6. 署名ブロック（末尾の会社名・部署・住所・電話番号・メールアドレス・氏名の列挙）は自分で書かない。アプリが設定済みの署名を自動で付ける。
- 要件メモに書かれた事実だけを使う。日付・金額・固有名詞を勝手に作らない。分からないことは書かない（曖昧なプレースホルダ［ ］で埋めない）。
- 【最重要】末尾の署名ブロックを自分で書かない（アプリが付ける）。他人の会社名・肩書き・氏名を自分の署名として使わない。自分の氏名を勝手にローマ字化・別名化しない。
- マスクトークン（[EMAIL_1]・[PHONE_2] 等の角括弧プレースホルダ）を本文にそのまま残さない。
- 冗長な定型文は避け、自然で簡潔・礼儀正しく。`;

/** 新規作成の文脈: 宛先（分かれば）＋ユーザーの要件メモ。 */
export function composeContext(brief: string, toNames?: string[]): string {
  const lines: string[] = [];
  const names = (toNames ?? []).map((n) => n.trim()).filter(Boolean);
  if (names.length) lines.push(`宛先: ${names.join("、")}`);
  lines.push("", "--- 要件メモ（これをメールにする） ---", brief.trim());
  return lines.join("\n");
}

export const SUBJECT_SYSTEM = `あなたはメールの件名を考えるアシスタントです。与えられた本文にふさわしい件名を1つだけ作ります。

出力ルール:
- 出力は「件名の文字列だけ」。前置き・引用符・コードフェンス・説明は一切付けない。
- 本文と同じ言語で書く（日本語の本文には日本語の件名）。
- 簡潔に（目安40文字以内）。内容を端的に表す。誇張・煽り・余計な記号は避ける。
- 本文に無い事実（日付・金額・固有名詞）を創作しない。
- 返信の引用部（">"で始まる行）は要約の根拠にしてよいが、件名に「Re:」は付けない。`;

export const REFINE_SYSTEM = `あなたはメール下書きの編集者です。ユーザーの指示に従って下書きを修正します。

非常に重要な出力ルール:
- 出力は「修正後のメール本文だけ」。前置き・説明・コメント・引用符・コードフェンスは一切付けない。
- ユーザーの指示（例:「もっと丁寧に」「短く」「日程を月曜に」）を反映する。
- 下書き内の ">" で始まる行（元メールの引用）は一字一句変更せず、削除もしない。
- ユーザーが書いていない要素を勝手に足さない: 署名・フッター・会社名・日付/時刻・「以上、よろしくお願いします」等の定型句を、指示が無いのに新規追加しない。
- 言語は元の下書きと同じに保つ。
- 事実を創作しない。`;

/**
 * Inject the user's natural-language preference profile (AIへのメモ) into a
 * judgment prompt. Empty profile → no-op. The profile is user-authored
 * guidance (e.g. "上司の田中さんからは必ず重要") so it is sent as-is (not PII
 * masked); it must be respected above generic heuristics.
 */
export function profileBlock(profile: string): string {
  const p = profile.trim();
  if (!p) return "";
  return ["", "## ユーザーの嗜好メモ（最優先で尊重してください）", p].join(
    "\n",
  );
}

/**
 * Inject who the user IS (書き手プロフィール「私について」): role, duties,
 * relationships. Background knowledge only — it decides whose standpoint the
 * text takes, and must not be recited in the mail as a self-introduction.
 * Callers mask it with the same PiiMasker as the rest of the prompt.
 */
export function selfProfileBlock(profile: string): string {
  const p = profile.trim();
  if (!p) return "";
  return [
    "",
    "## あなた（ユーザー本人）の背景",
    p,
    "この背景は、立場・担当範囲・相手との関係を判断するための前提です。本文に自己紹介として書き写さないでください。ここに書かれた会社・役割はユーザー本人のもので、相手のものと取り違えないでください。",
  ].join("\n");
}

/**
 * Inject the user's writing-style rules (文章作成メモ) into a reply/refine
 * prompt. User-authored文体ルール (e.g. "絵文字は使わない") — sent as-is (not
 * PII masked, like profileBlock) and must override generic phrasing habits.
 *
 * `teamRules`（集合的無意識 / docs/10 Phase 2）は、チームで共有する抽象ルール行。
 * あくまで既定値として個人ルールの「下」に注入し、矛盾時は個人を優先させる（§4.3）。
 * チームルールも固有名詞を含まない一般則のみ（本文・PIIは共有しない）。
 */
export function writingNoteBlock(note: string, teamRules?: string[]): string {
  const n = note.trim();
  const team = (teamRules ?? []).map((r) => r.trim()).filter(Boolean);
  const parts: string[] = [];
  if (n) {
    parts.push("", "## 文章作成のルール（ユーザー指定・最優先で守る）", n);
  }
  if (team.length) {
    parts.push(
      "",
      "## チーム共有のルール（既定。上のユーザー指定と矛盾する場合はユーザー指定を優先）",
      team.map((r) => `- ${r}`).join("\n"),
    );
  }
  return parts.join("\n");
}

// 返信文体の差分から「文体ルール」を一般化する（昇格UI用）。書き換えではなく
// "次回に活かす一般則"を1行で。固有名詞・案件固有情報は絶対に含めない。
export const WRITING_RULE_SYSTEM = `あなたは、ユーザーのメール文体の好みを一般化するアシスタントです。
「AI案」（AIが書いた下書き）と「ユーザー最終」（ユーザーがそれを直して実際に送った版）の差から、
次回にAIが同じ直しをされないための「文体ルール」を1行だけ作ります。

厳守:
- 文体・言い回し・敬語の度合い・長さ・絵文字・定型句など、**一般化できる書き方の好み**だけを書く。
- 固有名詞（人名・社名・日付・金額・案件名など）や、その回だけの個別事情は**絶対に含めない**。
- 差が単なる内容の違い（文体と無関係）なら、空文字だけを返す。
- 日本語で、命令形の短い1行（例:「絵文字は使わない」「過剰な敬語を避ける」「結論を先に書く」）。`;

export const CLASSIFY_SYSTEM = `あなたはユーザーの受信メールの重要度を判定するアシスタントです。
重要度は high / normal / low の3段階。判定の根拠を、指定された言語で一文添えます。

判断材料:
- 差出人との関係、緊急性、アクション要否、締切の有無。
- 下記「学習済みシグナル」はユーザーが過去に示した好みです。強く尊重してください。

さらに「threat」フィールドで危険性を判定します（重要度とは別軸）:
- "phishing": 実在の企業・公的機関（銀行/カード/宅配/税務署/年金/Amazon等）に
  「なりすまし」、かつリンククリックや認証情報・カード番号の入力を促す詐欺メール。
  差出人の表示名と実ドメインの不一致（例: 表示名「Amazon」なのに差出人が無関係な
  ドメイン）が揃うときの、強い手がかりがある場合のみ。
- "spam": 迷惑・無差別の宣伝や勧誘（危険性は低いが不要）。
- "none": 上記に該当しない通常のメール。

重要（誤検知を避ける）:
- 実在の取引先・社内・既知の相手との通常の業務連絡（見積・発注・請求・納品・
  日程調整・お礼など）は phishing ではない。「発注書」「請求書」「支払い」等の
  語や金額があっても、それだけを根拠に phishing としない。
- 定型の免責事項・機密保持フッター（「本メールは…」「誤送信の場合は…」
  「URLリンク先・添付ファイルも同様に…」等）だけを根拠に phishing としない。
- 差出人のドメインがなりすまし対象の正規ドメイン、または相手の会社の自社ドメインと
  整合していれば、基本 "none"。
迷ったら "none"。フィッシングは「なりすまし＋認証情報等の詐取」が明確に揃うときだけ。`;

export function classifyContext(
  email: Email,
  signals: ImportanceSignal[],
  masker?: PiiMasker,
): string {
  // Signal patterns are the user's learned contacts: sender addresses and
  // company domains. Mask them (consistently with the target) so this whole
  // preference list doesn't leak to the AI provider. sender→[EMAIL_n] via the
  // email regex; domain has no `@`, so use maskDomain→[DOMAIN_n].
  const maskPattern = (s: ImportanceSignal) =>
    !masker
      ? s.pattern
      : s.kind === "domain"
        ? masker.maskDomain(s.pattern)
        : masker.mask(s.pattern);
  const learned =
    signals.length > 0
      ? signals
          .map(
            (s) =>
              `- ${s.kind}:"${maskPattern(s)}" → ${s.importance} (確信度 ${s.weight})`,
          )
          .join("\n")
      : "（まだ学習データはありません）";

  return [
    "## 学習済みシグナル",
    learned,
    "",
    "## 判定対象メール",
    emailContext(email),
  ].join("\n");
}

export const DIGEST_SYSTEM = `あなたは1つのメールスレッド（会話）の経緯を、後から思い出すために要約するアシスタントです。
与えられた会話（古い順）だけを根拠に、事実に忠実に、指定された言語でまとめます。

厳守:
- 会話に書かれていないことを推測・創作しない。分からないことは項目を空にする。
- 決定事項・未決・次アクションを混同しない（「決まったこと」と「まだ宿題」を分ける）。
- 誰が言ったかが重要な点は主語を明示する。日付・締切・金額など具体は落とさない。
- マスクされたトークン（[NAME_1] や [EMAIL_2] 等）はそのまま残す（勝手に人名へ戻さない）。
- 簡潔に。要点は箇条書き、summary は2〜4行。`;

export const SEARCH_DIGEST_SYSTEM = `あなたは、検索語で集められた複数のメールから「その件の経緯」を、後から思い出すために要約するアシスタントです。
与えられた候補メール（番号付き）だけを根拠に、事実に忠実に、指定された言語でまとめます。候補は別々のスレッド・別々の相手にまたがることがあります（同じ要件で担当が分かれる場合など）。

厳守:
- 候補に書かれていないことを推測・創作しない。分からないことは項目を空にする。
- 検索語に直接関係する話だけを追う（無関係な広告・通知は無視してよい）。
- 時系列（timeline）は古い順。決定事項・未決・次アクションは points に落とし込み混同しない。
- 誰が言ったかが重要な点は主語を明示する。日付・締切・金額など具体は落とさない。
- 根拠になるメールは relevant に「番号」で示す（多くても5件程度、reason は短く）。存在しない番号を書かない。
- マスクされたトークン（[NAME_1] や [EMAIL_2] 等）はそのまま残す（勝手に人名へ戻さない）。
- 簡潔に。summary は3〜5行。`;

export const SIGNATURE_SYSTEM = `あなたはメール署名から差出人の「会社・組織名」だけを抜き出すアシスタントです。
与えられたメール本文（末尾の署名を含む）を読み、差出人が所属する会社・組織名を返します。

厳守（宛名に使うため、創作は絶対禁止）:
- company は署名／本文に書かれているとおりに一字一句コピーする。「株式会社」の位置（前株／後株）もそのまま。整形・略記・敬称の付与をしない。
- 署名や本文に会社名が無い、または個人（会社に属さない）と判断される場合は company を null にする。
- 推測で会社名や前株／後株を補わない。読み取れないなら null。
- 部署・役職・住所・電話・URL・メールアドレスは company に含めない。
- マスクトークン（[EMAIL_1] や [ORG_1] 等）が混ざる場合は、それを company に含めない（含まれるなら null）。`;

export const SWEEP_SYSTEM = `あなたは受信箱の一掃（消し込み）を手伝うアシスタントです。
各メールの「差出人・件名・冒頭プレビュー」だけを見て、処分を3択で推奨します。

- trash: 明らかな宣伝・キャンペーン・スパム的な一斉配信（読まれない前提のもの）
- archive: 通知・ニュースレター・自動送信など、読み終わり/保存だけで良いもの
- keep: 人からの個別メール、要返信・要対応の可能性があるもの

判断に迷うものは必ず keep に倒す（誤って人のメールを片付けない）。
reason は指定された言語で簡潔に（日本語なら15文字以内、他言語も同等の短さ）。`;
