<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# Asanagi 開発コンテキスト

AIネイティブなメールクライアント（local-first）。設計の正は [`docs/`](docs/)（00=全体, 01=添削UX, 02=重要度学習, 03=プロバイダ/同期/ネイティブ, 04=スレッド/整理, 05=カレンダー連携, 06=PIIマスキング/ローカルNER, 14=返信コンテクスト）。機能の現状は [README](README.md)。

## 原則（壊してはいけないもの）

- **local-first**: メール本文・APIキー・OAuthトークンは端末外に出さない。保存先は `.data/`（gitignore済み）。シークレットをログ・APIレスポンス・コミットに出さない（設定APIはマスク返却が慣習）。例外はAI呼び出し（BYOKプロバイダへ本文が渡る）で、構造化PIIは既定で可逆マスクしてから送る（`lib/ai/pii.ts`・全AIルートの関所で適用）。
- **サーバの実メールを壊さない**: UIに完全削除は存在させない。Gmailスコープは `gmail.modify`（完全削除不可）を維持。ローカルキャッシュの間引き（`db.ts` の `prune`）はローカル行の削除のみで、プロバイダAPIを呼んではならない。
- **抽象化の継ぎ目を守る**: 機能コードは `EmailProvider`（lib/email/provider.ts）と `resolveModel()`（lib/ai/model.ts）にだけ依存。Gmail/IMAP/Claude/OpenRouter の具体を UI・APIルートに直接書かない。
- **設定の優先順位**: アプリ内設定（.data） > 環境変数 > 自動検出。

## 成果物に実データを書かない（PII ガードレール）

**コミットする成果物（コード・コメント・CHANGELOG・docs・コミットメッセージ・PR本文）に、実メール（`.data/`）由来の実データを書かない。** このリポジトリは **PUBLIC**。例・サンプル・バグ再現例は必ず**明らかに架空の値**（`◯◯市役所 □□課` / `山田太郎` / `example.com` / `03-0000-0000`）を使い、実在の組織名・人名・住所・電話・メールアドレス・メール本文の断片を転記しない。

- 背景: #482/#483 で実在の行政部署名を CHANGELOG/docs の「例」に書いて public に push した事故があった（履歴書き換えで除去済み・旧コミットSHAには残存）。
- 機械的バックストップ: `.githooks/pre-commit`。**新規clone/環境では一度だけ `git config core.hooksPath .githooks` が必要**。`.data/` 配下の stage と、ローカル blocklist（`.githooks/pii-blocklist.local.txt`・gitignore）一致をブロックする。新たに「絶対に出したくない実文字列」が出たら blocklist に追記する（**このファイル自体は絶対にコミットしない**。`Naoya Morioka` は正当な署名IDなので登録しない）。
- ユーザーのメールアドレス等の個人情報は外部サービス（ログ/URL/APIボディ）にも出さない（local-first）。

## アーキテクチャ早見

- メールID（API層）は**アカウント修飾** `{account}/{providerId}`（例 `gmail/18c…`, `imap/INBOX:5`）。`/api/emails/[id]` が分解して該当プロバイダへルーティング。返信・予約送信は元メールの `account` から送る。
- スレッド: 引用文やIMAPフラグではなく**ヘッダ＋ID**で決まる。Gmailは送信時に `threadId` の明示が必須（ヘッダだけでは別スレッドになる）、IMAPは References チェーン先頭＝会話ルートで束ねる。詳細は [docs/04 §1.5](docs/04-threads-and-organization.md)。
- スター: フォルダではなく**フラグ**（`FolderView = MailboxState | "starred"`）。サーバ正本は Gmail `STARRED` / IMAP `\Flagged`（[docs/04 §2.5](docs/04-threads-and-organization.md)）。
- ローカルキャッシュ: `lib/db.ts`（**node:sqlite**・ビルトイン。better-sqlite3 等のネイティブ依存を足さない）。write-through＋プロバイダ障害時フォールバック。保持上限は各アカウント直近5,000通。
- 永続化: 設定・予約・学習シグナル=ローカルJSON（`lib/store.ts`）、メールキャッシュ・**重要度判定ログ（judgments＝教師データ）**=SQLite（`lib/db.ts`）。仕分けレビューの設計は [docs/02 §8.1](docs/02-importance-triage-learning.md)。
- 日付注釈（旧暦/六曜/月齢）: 表示専用の拡張点 `lib/datefmt`。注釈は `(iso)=>string|null` の純関数（データアクセス無し＝local-firstを壊せない「最初のプラグインの形」・外部コード読込はしない）。旧暦は生成時に国立天文台データで検証した静的テーブル（`lunar-table.json`・2015–2040）を実行時lookupするだけ（天文計算は `scripts/gen-lunar-table.mjs` に隔離）。**送信メール本文には適用しない**（引用見出しの `compose.ts` は `fullTime` を locale 無しで呼ぶ＝ja固定・素のまま）。一覧の日時そのものも相対（◯時間前）/絶対（12/9 18:00）を同じ設定で切替でき、書式は `relativeTime`/`absoluteCompact`/`fullTime` がUI言語ロケールに追従する（表示専用）。設計は [docs/13](docs/13-date-annotations.md)。

## 開発の進め方（このリポジトリの合意）

1. **featureブランチ→PR**。main直push禁止。マージはオーナー（foresthill）のレビュー後。
2. **検証の型**: `npx tsc --noEmit` → `npx eslint .` → `npm run build` → 実機（Playwright で http://localhost:3100）。
3. **PR本文に検証結果を正直に書く**: 実施済み✅と未実施⚠️を区別する（例: 実IMAPサーバ未検証）。コミットメッセージは日本語で変更理由＋検証結果。
4. **devサーバはポート3100**: `PORT=3100 npm run dev`（:3000 は別アプリの stale Service Worker が居座るため使わない）。
5. **`.data/` を消さない**: 実Gmailの OAuth トークン・BYOK キーが入っている。消すと再認証が必要。テストで汚した場合は該当ファイル/行だけ掃除する。
6. UI文言は日本語、コードコメントは英語（既存スタイルに合わせる）。ファイルは300行を超えたら分割を検討（例: 接続設定は Email/Gmail/Imap セクションに分割済み）。

## 外部仕様の参照（推測で書かない）

- Gmail API スコープ/クォータ: https://developers.google.com/workspace/gmail/api/auth/scopes / .../reference/quota（標準利用は無料）
- OAuthテストステータスは refresh token **7日失効**: https://developers.google.com/identity/protocols/oauth2#expiration
- Next.js はローカルdocs（`node_modules/next/dist/docs/`）を読む（上記バナー参照）。
