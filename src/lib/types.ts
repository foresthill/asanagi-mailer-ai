// Core domain types shared across the app.

// "junk" = 迷惑メール: Gmail SPAM label / IMAP \Junk special-use folder. A real
// server mailbox (not a view), so moving mail in/out hits the provider.
export type MailboxState =
  | "inbox"
  | "archived"
  | "trashed"
  | "sent"
  | "junk";

/** What the folder pane can show: a real mailbox or the starred view
 *  (スター付き is a flag spanning folders, not a folder itself). */
// "starred" / "vip" are filtered VIEWS over the inbox, not server folders:
// "starred" = \Flagged mail, "vip" = mail from senders labeled 重要取引先 in 連絡先.
export type FolderView = MailboxState | "starred" | "vip";

export type Importance = "high" | "normal" | "low";

export interface EmailAddress {
  name?: string;
  email: string;
}

/** Parsed meeting invite (text/calendar part or body join URL). docs/05 */
export interface MeetingInvite {
  /** iCalUID — duplicate-proof key for Google Calendar import. */
  uid?: string;
  summary?: string;
  /** ISO 8601 datetime, or YYYY-MM-DD when allDay. */
  start?: string;
  end?: string;
  allDay?: boolean;
  location?: string;
  organizer?: EmailAddress;
  /** Teams / Meet / Zoom join URL. */
  joinUrl?: string;
  /** iTIP method — REQUEST (invite) / CANCEL (中止). */
  method?: string;
  /** Has RRULE — shown as 定期; registration adds the first occurrence. */
  recurring?: boolean;
}

/** Attachment metadata (bytes are fetched on demand, never cached). */
export interface Attachment {
  /** Gmail: attachmentId / IMAP: part index — how to fetch the bytes. */
  id: string;
  filename: string;
  mimeType: string;
  /** Size in bytes (best-effort). */
  size?: number;
}

export interface Email {
  id: string;
  threadId: string;
  from: EmailAddress;
  to: EmailAddress[];
  cc?: EmailAddress[];
  /** BCC — present only on our own sent copies (送信証跡). Never visible
   *  to recipients (mail protocol strips it on delivery). */
  bcc?: EmailAddress[];
  subject: string;
  /** Short preview snippet (first ~140 chars of body). */
  snippet: string;
  /** Full plain-text body. */
  body: string;
  /** Original HTML body when present (not cached — live fetches only). */
  html?: string;
  date: string; // ISO 8601
  read: boolean;
  /** Starred / favorite — synced to the server (Gmail STARRED, IMAP \Flagged). */
  starred?: boolean;
  state: MailboxState;
  /** AI-assigned importance, populated lazily by the classifier. */
  importance?: Importance;
  /** Short AI rationale for the importance score (for transparency). */
  importanceReason?: string;
  /** Provider-specific message id used for threading (In-Reply-To). */
  messageId?: string;
  /** Which connected account this email belongs to (gmail | imap | mock). */
  account?: string;
  /** True when we have sent a message in this conversation (返信済み). */
  replied?: boolean;
  /** Total cached messages in this conversation (spans folders). Labels the
   *  list's conversation badge with the true size = what inline expansion shows. */
  threadCount?: number;
  /** Detected threat class — dangerous mail is a different axis from importance:
   *  a newsletter is "low" but safe, phishing is "low" AND dangerous. */
  threat?: "spam" | "phishing";
  /** Meeting invite found in this mail (live fetches only — not cached). */
  invite?: MeetingInvite;
  /** Attachments on this mail (metadata only — bytes fetched on demand). */
  attachments?: Attachment[];
  /**
   * Has at least one *real* attachment (inline images excluded). Persisted to
   * the cache as a boolean so the list 📎 indicator works without the full
   * attachment metadata (which the cache doesn't store).
   */
  hasAttachment?: boolean;
}

export interface DraftRequest {
  email: Email;
  /** Sending account when it differs from the mail's own. */
  account?: string;
  /** Optional free-form guidance the user gives up front. */
  guidance?: string;
  /** Conversation so far (oldest first) — context for the draft. */
  history?: Email[];
}

export interface Draft {
  subject: string;
  body: string;
}

/**
 * 返信文体の教師データ（個人的無意識）: AIが生成した下書き本文と、ユーザーが
 * 実際に送った自筆部分のペア。差分が「このユーザーはAIのどこを直すか」という
 * 教師信号になる。本文を含むため **ローカル専用**（.data、学習履歴gitにも
 * 載せない）。判定学習(signals)と同じ pull 型で、ここでは素材を貯めるだけ。
 */
export interface WritingSample {
  /** 送信元アカウント（gmail / imap）。 */
  account?: string;
  /** 件名（文脈把握用・任意）。 */
  subject?: string;
  /** AIが出した下書きの自筆部分（引用なし）。 */
  ai: string;
  /** ユーザーが実際に送った自筆部分（引用を除いた head）。 */
  final: string;
  /** AI下書きを編集したか（false = そのまま採用＝肯定信号）。 */
  edited: boolean;
  /** 記録時刻（ISO）。 */
  at: string;
}

export type SendStatus =
  "scheduled" | "sending" | "sent" | "failed" | "canceled";

/**
 * An outgoing attachment carried with a send/draft/schedule. Bytes travel as
 * base64 in the JSON body (local-first: drafts/schedules persist to `.data`),
 * so total size is capped client- and server-side (see ATTACHMENT_TOTAL_CAP).
 */
export interface OutgoingAttachment {
  filename: string;
  mimeType: string;
  /** base64-encoded file content (no data: prefix). */
  content: string;
  /** Size in bytes of the decoded content (for the UI + size guard). */
  size: number;
  /**
   * Content-ID for an inline image referenced from the HTML body as
   * `cid:<cid>`. When set, the part is sent inline (multipart/related,
   * Content-Disposition: inline) rather than as a downloadable attachment.
   */
  cid?: string;
}

export interface OutgoingMessage {
  to: EmailAddress[];
  cc?: EmailAddress[];
  /** Blind carbon copy — never shown to other recipients. */
  bcc?: EmailAddress[];
  subject: string;
  body: string;
  /**
   * Optional HTML alternative. When present, providers send multipart/alternative
   * (text=body, html=this). Built at send time from the plain body + the
   * original's quoted HTML (replies) — body stays the plain-text fallback.
   */
  html?: string;
  /** Files to attach (base64). Omitted/empty = no attachments. */
  attachments?: OutgoingAttachment[];
  /** messageId of the email being replied to, for threading. */
  inReplyTo?: string;
  /**
   * Conversation to attach the reply to. Gmail requires this threadId on
   * the send request (headers alone don't thread); for IMAP it is the root
   * Message-ID and goes into the References chain.
   */
  threadId?: string;
  /** Account to send from (gmail | imap | mock). Default: auto-detected. */
  account?: string;
}

export interface ScheduledSend extends OutgoingMessage {
  id: string;
  /** ISO 8601 time to send. */
  sendAt: string;
  status: SendStatus;
  createdAt: string;
  error?: string;
}

/**
 * A saved (unsent) draft. Local-first: kept in `.data/` only, never pushed to
 * the provider's Drafts folder — the composer content stays on the device.
 * Threading fields (inReplyTo/threadId) are preserved so a reply draft still
 * threads when finally sent.
 */
export interface SavedDraft extends OutgoingMessage {
  id: string;
  /** ISO 8601 last-updated time. */
  updatedAt: string;
  /**
   * Whether HTML送信 was on when the draft was saved. Persisted INSTEAD of the
   * built `html` (inherited from OutgoingMessage): a reply's html embeds the
   * quoted original — including inline base64 images — and can reach 10MB+ per
   * draft, bloating drafts.json. The html is rebuilt from body+quote at send
   * time, so a draft only needs this flag to restore the toggle on reopen.
   */
  htmlSend?: boolean;
  /**
   * Set when a send ATTEMPT failed and the composed message was auto-retained
   * here so it is never lost. Drives the sidebar「未送信」alert. Absent for an
   * ordinary draft; cleared by deleting the draft on a successful resend.
   */
  failedSend?: {
    /** Human-readable failure reason (already localized server→client). */
    error: string;
    /** ISO 8601 time of the failed attempt. */
    at: string;
  };
}

/**
 * A piece of learned knowledge about what matters to this user.
 * This is the seed of the per-user RAG / importance knowledge base.
 */
export interface ImportanceSignal {
  id: string;
  /** Matching key — a sender email, domain, keyword, or project (repo等). */
  pattern: string;
  kind: "sender" | "domain" | "keyword" | "project";
  importance: Importance;
  /** How many times the user has confirmed this signal. */
  weight: number;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// AI provider configuration (BYOK)
// ---------------------------------------------------------------------------

export type AIProvider = "anthropic" | "openai" | "openrouter" | "gateway";

/**
 * User-supplied AI connection settings (Bring Your Own Key). Persisted
 * locally; keys never leave the device. `provider: "auto"` lets the app
 * pick a provider from whichever keys are present.
 */
export interface AISettings {
  provider?: AIProvider | "auto";
  /** 構造化PII（メアド・電話番号等）をAI送信前にマスクする。既定ON。 */
  piiMask?: boolean;
  /** 人名・社名もローカルNERでマスクする（実験的・既定OFF・初回モデル読込あり）。 */
  nerMask?: boolean;
  /**
   * Provider-specific model ids（プロバイダごとに別保存）。切替時に各プロバイダの
   * モデルが復元される。空 → 既定モデル。旧 `model`（共通1個）は後方互換の
   * フォールバックとして残す（models[provider] → model → env → 既定の順）。
   */
  models?: Partial<Record<AIProvider, string>>;
  /** Provider-specific judgment model ids（同上）。空 → その provider の `models`。 */
  judgmentModels?: Partial<Record<AIProvider, string>>;
  /** @deprecated 旧・全プロバイダ共通モデル。新規は `models` を使う（後方互換で残す）。 */
  model?: string;
  /**
   * @deprecated 旧・共通 judgment モデル。新規は `judgmentModels`。
   * Cheaper model for the high-volume, low-stakes judgments (朝の一凪 /
   * 重要度判定). Empty → use `model`. Reply drafting & 添削 always use `model`.
   */
  judgmentModel?: string;
  /** API keys keyed by provider. Stored locally only. */
  keys?: Partial<Record<AIProvider, string>>;
  /**
   * TypeSafe AI (Jev / System One) API key. When set, the classification tasks
   * (importance / threat / 朝の一凪の処分) run on Jev instead of the LLM —
   * typed values + confidence, far faster/cheaper for classification. Reply
   * drafting / 添削 / 要約 stay on the LLM (Jev doesn't generate text). Local only.
   */
  jevApiKey?: string;
  /**
   * Which endpoint serves Jev: "typesafe" (直契約・jevApiKey) or "openrouter"
   * (既存の OpenRouter キー keys.openrouter を再利用・別契約不要)。既定は typesafe。
   * 同じ System One API なので接続口だけの違い（SDK の baseURL を切替）。
   */
  jevEndpoint?: "typesafe" | "openrouter";
  /**
   * Custom base URL for the `openai` provider — points at any OpenAI-compatible
   * endpoint (e.g. a local/on-prem Ollama's `/v1`, http://localhost:11434/v1).
   * Empty → the provider's default endpoint. Lets the mail AI run fully on-prem
   * (bodies never leave the LAN). The `keys.openai` value, if set, is sent as the
   * Bearer token (works with a reverse-proxy that gates Ollama); a bare local
   * Ollama needs no key.
   */
  baseUrl?: string;
  /**
   * Opt-in fallback for when the on-prem endpoint (provider `openai` + `baseUrl`,
   * e.g. an Ollama behind an SSH tunnel) is unreachable. When set to a cloud
   * provider (that has a key configured), the mail AI automatically switches to
   * it instead of failing — with PII masking FORCED on, since bodies would then
   * leave the LAN. `"none"` / empty → no fallback (AI just stops; safest, default).
   * Only consulted while the active provider is on-prem.
   */
  fallbackProvider?: AIProvider | "none";
}

// ---------------------------------------------------------------------------
// Email account configuration (in-app connect)
// ---------------------------------------------------------------------------

/**
 * User-supplied email connection settings. Like AISettings these are
 * persisted locally only — OAuth tokens and passwords never leave the device.
 * All field values are strings (numbers/bools encoded) so the store can
 * uniformly treat blank as "clear this field".
 */
/** Gmail アカウントの資格情報（BYO OAuth クライアント）。 */
export interface GmailAccountSettings {
  /** Your own Google Cloud OAuth client (BYO client). */
  clientId?: string;
  clientSecret?: string;
  /** Issued once via the consent flow; presence = connected. */
  refreshToken?: string;
  /** Connected account address, for display. */
  address?: string;
  /** このアカウントの受信箱の表示開始日 (YYYY-MM-DD)。 */
  inboxCutoff?: string;
}

/** IMAP/SMTP アカウントの資格情報・設定。 */
export interface ImapAccountSettings {
  /** このアカウントの受信箱の表示開始日 (YYYY-MM-DD)。 */
  inboxCutoff?: string;
  /** 送信時の差出人表示名（例: 森岡尚哉）。空なら省略（アドレスのみ）。 */
  fromName?: string;
  host?: string;
  port?: string; // default "993"
  secure?: string; // "false" to disable TLS
  user?: string;
  password?: string;
  archiveFolder?: string; // default "Archive"
  trashFolder?: string; // default "Trash"
  junkFolder?: string; // default "Junk"（未設定でも \Junk 特殊用途を自動検出）
  sentFolder?: string; // default "Sent"
  // SMTP (send); blank fields fall back to the IMAP values.
  smtpHost?: string;
  smtpPort?: string; // default "465"
  smtpSecure?: string;
  smtpUser?: string;
  smtpPassword?: string;
  smtpFrom?: string;
}

/**
 * 多アカウント（docs/11・v0.6）。1アカウント = 1バックエンド。`id` は
 * メールIDの account 修飾子 `{account}/{providerId}` に使う安定キー。移行時は
 * 既存キャッシュ/下書き/予約と互換にするため "gmail"/"imap" を踏襲する。
 * Phase 1 では legacy の単数 gmail/imap から導出するだけ（ストレージ/UIは据え置き）。
 */
export interface MailAccount {
  id: string;
  type: "gmail" | "imap";
  /** 表示名（例 "会社(Acme)" "個人Gmail"）。 */
  label: string;
  /** 表示用アドレス。 */
  address?: string;
  gmail?: GmailAccountSettings;
  imap?: ImapAccountSettings;
}

export interface EmailSettings {
  /** Which backend drives the mailbox; "auto" detects from credentials. */
  active?: "auto" | "gmail" | "imap" | "mock";
  /**
   * 受信箱の表示開始日（YYYY-MM-DD・任意）。これより古いメールは受信箱に
   * 出さない＝大量の過去メールを遡らずに「受信箱ゼロ」に到達できる。
   * サーバ上のメールには一切手を付けない（表示と取得クエリだけの地平線）。
   * アカウント別の gmail.inboxCutoff / imap.inboxCutoff が優先され、
   * この値は未設定アカウントのフォールバック。
   */
  inboxCutoff?: string;
  gmail?: GmailAccountSettings;
  imap?: ImapAccountSettings;
  /**
   * 多アカウント（docs/11・v0.6, Phase 2〜で正）。未設定なら legacy の
   * 単数 gmail/imap から導出する（Phase 1）。
   */
  accounts?: MailAccount[];
  /** 表示対象アカウント id（"all"=統合）。Phase 1 では未使用（UI据え置き）。 */
  activeAccountId?: string;
}

// ---------------------------------------------------------------------------
// Project Hub (プロジェクト・ハブ) — mail をアクティブ案件にまとめて、進捗と
// 次アクションを一覧する。行データは AI 抽出（pull型）でローカルに保存し、
// 実データは端末外に出さない（.data/projects.json）。
// ---------------------------------------------------------------------------
export interface ProjectParty {
  /** 相手先の会社・組織名 */
  org: string;
  /** 担当者名（任意） */
  person?: string;
}

export interface Project {
  id: string;
  /** 案件名 */
  name: string;
  /** 区分・カテゴリ（短く） */
  tag?: string;
  parties: ProjectParty[];
  status: "進行中" | "要確認" | "完了";
  /** 進捗の一言（例: NDA締結・提案準備） */
  statusLabel: string;
  /** 進捗率の推定 0-100 */
  pct: number;
  priority: "高" | "中" | "低";
  /** 期限・次の予定（あれば） */
  due?: string;
  /** 次アクション */
  next: string;
  /** 備考 */
  memo?: string;
  /** 情報源の最終更新（ISO） */
  updated: string;
  /** この案件の最新メールの id（account/xxx）— 一覧から本文へ飛ぶ用。 */
  anchorId?: string;
  /**
   * 誰待ち（docs/12）: 案件が「今どちらの行動待ちか」。決定論で GET 時に算出し、
   * 保存はしない（pull型）。`side="them"`=相手待ち / `side="me"`=自分待ち（要返信）、
   * `days`=最後の動きからの滞留日数。判定不能（最新メール不明）なら省略/null。
   */
  waiting?: { side: "them" | "me"; days: number } | null;
}

export interface ProjectHub {
  projects: Project[];
  /** 生成日時（ISO） */
  generatedAt?: string;
}

/**
 * プロジェクト・ハブの表示設定（local-first・.data/projects-settings.json）。
 * いまは誰待ち（docs/12）の「相手待ちを強調するまでの滞留日数」だけ。表示の閾値であって
 * 判定ロジック（computeWaiting）は変えない。
 */
export interface ProjectsSettings {
  /** 相手待ちを強調色にするまでの滞留日数（既定 3・範囲 1〜60）。 */
  stalledDays?: number;
}

/**
 * 除外した案件の学習データ。プロジェクト・ハブは AI 抽出（pull型）なので、無関係な
 * 案件（bitcoin 等のOSS通知・自分のビジネスと無関係な営業）を除外したら、その特徴を
 * 憶えて次回以降の生成から弾く（プロンプト依存にせず生成後に post-filter で確実に）。
 */
export interface ExcludedProject {
  /** 正規化した案件名（一意キー・解除にも使う）。 */
  key: string;
  /** 表示用の元の案件名。 */
  label: string;
  /** 正規化した相手先org群（再生成で名前が変わっても org で弾けるように）。 */
  orgs: string[];
  addedAt: string;
}

/** 連絡先ラベル: 重要取引先 / 通常 / 迷惑（スパム）。 */
export type ContactLabel = "vip" | "normal" | "spam";

/** 差出人の色分け（最小 Rules）。一覧行の左アクセントに使う。undefined=色なし。
 *  パレットの実体（表示名・hex）は src/lib/contact-colors.ts。 */
export type ContactColor =
  | "red"
  | "orange"
  | "amber"
  | "green"
  | "teal"
  | "blue"
  | "purple"
  | "pink";

/**
 * 連絡先メタデータ（手入力＋AI抽出）。会社(ドメイン)単位を既定に、個人(アドレス)
 * 単位で上書きする。`company` は署名どおり verbatim に持つ（"株式会社玉那覇" /
 * "玉那覇株式会社" の前株/後株はこの文字列がそのまま保持する＝推測しない）。
 * 実メールの宛名に使うため、値は創作せず、署名にある文字列か手入力のみ。
 */
export interface ContactMeta {
  /** scope=domain なら "example.com"、scope=person ならメールアドレス。 */
  key: string;
  scope: "domain" | "person";
  label?: ContactLabel;
  /** 会社名（署名どおり／手入力・前株後株はこの文字列が保持）。 */
  company?: string;
  /** 敬称（既定は「様」。会社宛なら「御中」等）。 */
  honorific?: string;
  tags?: string[];
  /** 一覧での色分け（差出人で色付け・最小 Rules）。undefined=色なし。 */
  color?: ContactColor;
  /** AI抽出で入れた項目か（ユーザー確認前の目印）。手入力/確認後は false。 */
  aiSuggested?: boolean;
  updatedAt: string;
}

/** ドメイン既定＋個人上書きをマージした、呼び出し側が使う解決済みメタ。 */
export interface ResolvedContactMeta {
  label?: ContactLabel;
  company?: string;
  honorific?: string;
  tags: string[];
  color?: ContactColor;
}

/**
 * メール仕分けルール（Mac メール風 Rules）。条件に合うメールへアクションを適用する。
 * v1 のアクションは「色を付ける」のみ（一覧行の左アクセント）。色はローカルの表示
 * 属性でサーバを一切変更しないため、保存した瞬間に新着・既存すべてへライブ反映する
 * （一覧描画時に評価）。local-first: .data(rules.json) にのみ保存する。 */
export type RuleField = "from" | "subject" | "recipient" | "hasAttachment";
/** from のみ domainIs / equals を持つ。subject / recipient は contains 固定。 */
export type RuleOp = "contains" | "domainIs" | "equals";

export interface RuleCondition {
  field: RuleField;
  /** from/subject/recipient 用。hasAttachment では未使用。 */
  op?: RuleOp;
  /** from/subject/recipient の照合値。hasAttachment では "yes"(あり)/"no"(なし)。 */
  value?: string;
}

/**
 * ルールのアクション種別。
 * - color: 一覧の行に色付け（描画時のみ・サーバ不変＝従来どおり）
 * - star : スター（Gmail STARRED / IMAP \Flagged）を付ける（非破壊）
 * - todo : TODO（あとで）に積む（端末内のみ・非破壊）
 * - archive / junk: アーカイブ / 迷惑メールへ移動（サーバのメールを動かす＝破壊的寄り）
 * star/todo は受信時に自動適用、archive/junk は「今すぐ適用」ボタンでのみ実行する。
 */
export type RuleActionType = "color" | "star" | "todo" | "archive" | "junk";

export interface RuleAction {
  type: RuleActionType;
  /** color のときのみ使用。 */
  color?: ContactColor;
}

export interface MailRule {
  id: string;
  /** ユーザーが付ける名前（例「請求メール」）。 */
  name: string;
  enabled: boolean;
  /** all=すべての条件(AND) / any=いずれかの条件(OR)。 */
  match: "all" | "any";
  conditions: RuleCondition[];
  /** v1 は color のみ。 */
  actions: RuleAction[];
  /** 評価順＝優先度。小さいほど上位（先に評価・先勝ち）。 */
  order: number;
  updatedAt: string;
}

/**
 * TODO（「あとで」）— メールを後で対応するタスクとして印を付ける。スター（お気に入り＝
 * フラグ）とは別軸で、任意の期限＋アプリ内リマインドを持つ。local-first: .data にのみ
 * 保存し、一覧レンダリングのため件名・差出人・日時のスナップショットを保持する
 * （元メールを都度取りに行かなくてよい）。将来 MCP / カレンダー等へ連携する source。
 */
/** 1通の要約（thread-digest の構造化出力）。 */
export interface AiSummary {
  summary: string;
  decisions: string[];
  open: string[];
  nextActions: string[];
  keyDates: string[];
  participants: string[];
}

/**
 * メールごとに保存するAI出力（閲覧補助）。開き直しても消えないよう `.data` に保持。
 * local-first: AIへ送るのは本文（PIIマスク済）だが、保存するのは生成結果のみ。
 */
export interface AiCacheEntry {
  /** 言語コード → 本文（引用を除く）の訳文。 */
  translations?: Record<string, string>;
  /** 言語コード → 引用（過去のやりとり）の訳文。「引用も訳す」で別途生成。 */
  translationsQuote?: Record<string, string>;
  /** スコープ（"message" | "thread"）→ 要約。 */
  summaries?: Partial<Record<"message" | "thread", AiSummary>>;
  updatedAt?: string;
}

export interface TodoItem {
  /** TODO の一意キー。メール単位＝account修飾のメールID（`{account}/{providerId}`）、
   *  スレッド単位＝`{account}/thread:{threadId}`（メールIDと衝突しない名前空間）。 */
  id: string;
  account?: string;
  /** 単位。"thread"＝会話まるごと（既定の付け方）、"message"＝この1通だけ。
   *  未指定は後方互換で message 扱い（旧データ）。 */
  kind?: "thread" | "message";
  /** 所属する会話ID（両種で保持：会話ごとの重複排除・ネスト表示に使う）。 */
  threadId?: string;
  /** スレッドTODOを開くときに表示する起点メールID（付けた時点の1通）。 */
  anchorId?: string;
  /** 一覧表示用スナップショット。 */
  subject?: string;
  fromName?: string;
  fromEmail?: string;
  date?: string;
  createdAt: string;
  /** 任意の期限（ISO）。 */
  due?: string;
  /** 任意の自由メモ（件名だけでは分からないタスクの中身を書く）。端末内のみ。 */
  note?: string;
  done?: boolean;
  doneAt?: string;
  /** OpenProject に送った場合の work package id（重複送信の抑止＆リンク表示用）。 */
  opWorkPackageId?: string;
  /** その work package の URL（ブラウザで開く用）。 */
  opUrl?: string;
  /** devlog に送った場合の issue key（例 PJERP-123）。 */
  devlogIssueKey?: string;
  /** その issue の URL。 */
  devlogUrl?: string;
  /** Nextcloud カレンダーに登録した場合の VEVENT UID（二重登録の抑止＆済み表示）。 */
  ncEventUid?: string;
  /** Google カレンダーに登録した場合の event id（済み表示用）。 */
  gcalEventId?: string;
  /** その Google カレンダー予定の htmlLink（開く用）。 */
  gcalUrl?: string;
}

// ---------------------------------------------------------------------------
// OpenProject 連携（インテグレーション） — TODO / メールを OpenProject の
// work package として起票する。接続情報（URL・APIキー・既定プロジェクト）は
// ローカルのみ（.data/openproject-settings.json）。APIキーは端末外に出さない。
// ---------------------------------------------------------------------------
export interface OpenProjectSettings {
  /** インスタンスの base URL（例 https://openproject.example.com、末尾スラッシュ無し）。 */
  baseUrl?: string;
  /** APIトークン（OpenProject の アカウント設定 → アクセストークン で発行）。ローカル保存のみ。 */
  apiKey?: string;
  /** 既定の送り先プロジェクト id（送信は常にここへ）。 */
  projectId?: string;
  /** 既定プロジェクトの表示名（設定画面での確認用キャッシュ）。 */
  projectName?: string;
}

/** OpenProject の work package（pull 表示用・読み取り専用の最小フィールド）。 */
export interface OpWorkPackage {
  id: number;
  subject: string;
  /** ステータス名（例: New / In progress / Closed）。 */
  status?: string;
  /** タイプ名（例: Task / Feature）。 */
  type?: string;
  /** 期限（YYYY-MM-DD）。 */
  dueDate?: string;
  /** ブラウザで開く URL（…/work_packages/{id}）。 */
  url: string;
}

/** プロジェクト進捗の読み取り専用サマリ（毎日の「吸い上げ」用・オンデマンド pull）。 */
export interface OpProjectProgress {
  /** 既定プロジェクトの表示名（あれば）。 */
  projectName?: string;
  /** プロジェクト全体の WP 総数（API の total）。 */
  total: number;
  /** 実際に集計できた件数（取得上限により total より少ないことがある）。 */
  counted: number;
  /** ステータス別の件数（取得分からの集計・多い順）。 */
  byStatus: { status: string; count: number }[];
  /** 最近更新された WP（先頭数件・クリックで開く）。 */
  recent: OpWorkPackage[];
}

// ---------------------------------------------------------------------------
// devlog 連携（インテグレーション） — TODO / メールを devlog の issue として起票。
// devlog には外部REST APIが無く、トークン認証の入口は MCP エンドポイント
// （/api/mcp・Bearer dvlg_...）のみ。Asanagi は devlog の MCP クライアントとして
// list_projects / create_issue / list_issues を呼ぶ。接続情報はローカルのみ
// （.data/devlog-settings.json）。トークンは端末外に出さない。
// ---------------------------------------------------------------------------
export interface DevlogSettings {
  /** devlog の base URL（例 https://devlog-mu.vercel.app、末尾スラッシュ無し）。 */
  baseUrl?: string;
  /** MCP Bearer トークン（devlog のプロジェクト設定で発行した dvlg_...）。ローカル保存のみ。 */
  token?: string;
  /** 既定の送り先プロジェクトキー（例 PJERP）。 */
  projectKey?: string;
  /** 既定プロジェクトの表示名（設定画面での確認用キャッシュ）。 */
  projectName?: string;
}

// ---------------------------------------------------------------------------
// Nextcloud 連携（インテグレーション） — TODO の期限などを Nextcloud カレンダーに
// 予定として登録する（CalDAV）。接続情報（URL・ユーザー・アプリパスワード・対象
// カレンダー）はローカルのみ（.data/nextcloud-settings.json）。アプリパスワードは
// 端末外に出さない。
// ---------------------------------------------------------------------------
export interface NextcloudSettings {
  /** Nextcloud の base URL（例 https://cloud.example.com、末尾スラッシュ無し）。 */
  baseUrl?: string;
  /** ログインユーザー名。 */
  username?: string;
  /** アプリパスワード（設定→セキュリティ→アプリパスワードで発行）。ローカル保存のみ。 */
  appPassword?: string;
  /** 対象カレンダーの完全URL（CalDAV コレクション）。 */
  calendarUrl?: string;
  /** 対象カレンダーの表示名（設定画面の確認用キャッシュ）。 */
  calendarName?: string;
}

/** Nextcloud のカレンダー（CalDAV コレクション・選択用の最小フィールド）。 */
export interface NextcloudCalendar {
  /** コレクションの完全URL。 */
  url: string;
  /** 表示名。 */
  name: string;
}

// ---------------------------------------------------------------------------
// Obsidian 連携（インテグレーション） — 開いているメールを、ユーザーの Obsidian
// vault（ただのローカルフォルダ）内に Markdown ノートとして保存する。プラグイン不要・
// ネットワーク不要で、同じ端末上のフォルダに書き込むだけ。接続情報（vault パス・保存先
// サブフォルダ）はローカルのみ（.data/obsidian-settings.json）。本文は端末外に出ない。
// ---------------------------------------------------------------------------
export interface ObsidianSettings {
  /** vault のルート絶対パス（例 /Users/you/Documents/MyVault）。端末内のみ。 */
  vaultPath?: string;
  /** vault 内の保存先サブフォルダ（既定: Asanagi）。 */
  folder?: string;
}

// ---------------------------------------------------------------------------
// チーム共有ルール（集合的無意識 / docs/10 Phase 2・案A） — 返信文体の「抽象ルール行」
// だけをチームで共有する。共有の実体は同期フォルダ（Nextcloud/iCloud 等）に置いた
// team-rules.json というただのファイル。本文・生の差分・PII は一切共有しない。読み込みは
// マージ（プロンプトは個人ルール > チームルール）、書き戻しは opt-in の「チームに提案」のみ。
// 共有ファイルのパスはローカルのみ（.data/team-rules-settings.json）。
// ---------------------------------------------------------------------------
export interface TeamRulesSettings {
  /** 共有する team-rules.json の絶対パス（同期フォルダ内）。端末内のみ。 */
  filePath?: string;
}

/** devlog の issue（pull 表示用・読み取り専用の最小フィールド）。 */
export interface DevlogIssue {
  /** issue key（例 PJERP-123）。 */
  key: string;
  title: string;
  /** ステータス名。 */
  status?: string;
  /** 優先度（HIGH/NORMAL/LOW）。 */
  priority?: string;
  /** 期限（YYYY-MM-DD）。 */
  dueDate?: string;
  /** ブラウザで開く URL（…/projects/{key}/issues/{issueKey}）。 */
  url: string;
}
