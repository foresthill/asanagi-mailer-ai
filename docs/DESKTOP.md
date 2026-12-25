# デスクトップ配布（Tauri）＆自動アップデート — セットアップ手順

シニアエンジニア/CTO向けの実行手順。**署名鍵・配布ホスト・OS別ビルドは実マシンで行う工程**なので、本書のとおり一度通してから配布してください。

## 方式（何を作っているか）

Asanagi は Next.js/Node アプリです。デスクトップ版は **Tauri（軽量ネイティブ窓）** が起動時に、**同梱した Next standalone サーバ**を `node` で立ち上げ、`http://localhost:3100` を窓に読み込みます。

- 完全な Node 内蔵（Electron 的）はしない第一版。**マシンに Node.js 24 が必要**（`node:sqlite` 安定版。Linux 手順と同じ前提）。
- 将来 Node バイナリを sidecar 同梱すれば Node 不要インストーラにできる（第二版候補）。
- 実装済み配線: `src-tauri/src/lib.rs`（サーバ起動＋窓ナビゲート）、`npm run build:standalone`（→ `.next-standalone/standalone`）、`tauri.conf.json` の `bundle.resources`（standalone を `server/` として同梱）、`src-tauri/splash/`（起動スプラッシュ）、`tauri-plugin-updater` 配線。

## 最短で使える／配布する（優先ルート）

**A. 今すぐ使う（ビルド・署名・リリース不要）** — Linux の CTO 環境で:
```bash
git clone https://github.com/foresthill/asanagi-mailer-ai.git   # リポジトリは public
cd asanagi-mailer-ai && npm install
npm run build:standalone && PORT=3100 node .next-standalone/standalone/server.js
# → http://localhost:3100（要 Node.js 24）
```

**B. Release から AppImage を落とせるようにする** — Linux バンドルは mac から作れないため CI が最短。
`.github/workflows/desktop.yml` を用意済み。**タグを push すると ubuntu で AppImage/.deb をビルドし Release に添付**します:
```bash
git tag app-v0.1.0 && git push origin app-v0.1.0
```
（または GitHub の Actions 画面 → "Desktop build (Linux)" → Run workflow）
→ 完了後、リポジトリの Releases に AppImage が並び、CTO はそこからダウンロード。初回は署名なし・自動更新オフ（下記で有効化）。

## 前提ツール

- **Rust**（`rustup`）— `cargo` が必要。
- **Node.js 24**（`node:sqlite` 安定）。
- **Tauri CLI** — `npx tauri`（devDep `@tauri-apps/cli` 導入済）。
- OS別ビルド依存:
  - **macOS**: Xcode Command Line Tools（WKWebView はシステム）。
  - **Linux**: `webkit2gtk-4.1`, `libappindicator3`, `librsvg2`, `patchelf` 等（AppImage/deb 用）。
  - **Windows**: WebView2 ランタイム（Win11 は概ね同梱）、MSVC Build Tools。

## ビルド（ローカル）

```bash
npm install
npm run build:standalone     # .next-standalone/standalone を生成（confのbeforeBuildCommandでも自動実行）
npx tauri build              # OSに応じた .app/.dmg / .AppImage/.deb / .msi を生成
```

- 生成物: `src-tauri/target/release/bundle/...`
- 開発時の確認: 別ターミナルで `PORT=3100 npm run dev` を起動してから `npx tauri dev`。

## 実行時の挙動と注意

- 窓は起動時に**スプラッシュ**（`src-tauri/splash`）→ サーバ待機（最大 ~15s）→ `localhost:3100` へ遷移。
- ポートは **3100 固定**（`lib.rs` の `SERVER_PORT`）。将来は空きポート探索に変更推奨。
- **`.data/` の保存先を要確定**: OAuth トークン・BYOK キー・SQLite が入る。現状サーバは実行ディレクトリ基準で `.data` を作るため、アプリ資源ディレクトリが読み取り専用だと失敗しうる。**書込可能なユーザーデータ領域**（例: `~/Library/Application Support/Asanagi`, XDG data dir）を実行時に指すよう改修が必要 → **実ビルドで要検証**。
- 初回はアプリ内で Gmail 再認証と AI キー入力が必要（秘密情報はリポジトリに無い）。

## トラブルシューティング：起動時に「ローカルサーバを起動中」で止まる

原因のほぼ全ては **同梱サーバ（`node server/server.js`）が起動しない**こと。窓は最大 ~20s 待って、
ダメなら**エラーページ**を表示する（旧版は無言でハングした）。診断順：

1. **Node.js のバージョン**：`node --version` が **v22.5 未満**だと `node:sqlite` が無く即クラッシュ。
   → **Node.js 24（最低 22.5）**を入れて再起動。これが最頻。
2. **`node` が PATH に無い**：nvm/fnm 等で入れると GUI アプリ起動時の PATH に載らないことがある。
   → システムワイドに Node を入れる（`apt`/公式インストーラ/`/usr/local/bin` へのシンボリックリンク等）。
3. **詳細ログ**：サーバの stdout/stderr は **ユーザーデータ領域の `server.log`** に出る
   （Linux: `~/.local/share/<アプリID>/server.log`、macOS: `~/Library/Application Support/<アプリID>/server.log`）。
   ここに Node の実クラッシュ内容が出るので、それを見れば原因が特定できる。
4. **手動再現**：`.deb`/`.rpm` 展開先の `server/server.js` を直接
   `PORT=3100 ASANAGI_DATA_DIR=/tmp/asanagi node .../server/server.js` で起動するとエラーが即分かる。
5. **ポート衝突**：`lsof -nP -iTCP:3100 -sTCP:LISTEN` で 3100 が別プロセスに使われていないか確認。

恒久対策は **Node バイナリの sidecar 同梱**（Node 不要化・第二版候補、下記「検証状況」参照）。

## 自動アップデート（tauri-plugin-updater）

1. **署名鍵を生成**（秘密鍵は厳重保管・CI Secret へ。紛失＝以後の更新配信不可）:
   ```bash
   npx tauri signer generate -w ~/.tauri/asanagi.key
   ```
   出力された**公開鍵**を `src-tauri/tauri.conf.json` の `plugins.updater.pubkey` に貼る（現状は `REPLACE_WITH_TAURI_SIGNER_PUBLIC_KEY`）。

2. `bundle.createUpdaterArtifacts: true` 設定済 → `tauri build` が**署名済み更新アーティファクト＋ `latest.json`** を出力。ビルド時に秘密鍵を環境変数で渡す:
   ```bash
   TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.tauri/asanagi.key)" \
   TAURI_SIGNING_PRIVATE_KEY_PASSWORD="…" \
   npx tauri build
   ```

3. **配布**: `latest.json` と各OSの署名済みバンドルを配布先へ。`endpoints` は既定で GitHub Releases の
   `https://github.com/foresthill/asanagi-mailer-ai/releases/latest/download/latest.json` を指す。
   GitHub Release にアップロードするだけで配信可能（Thunderbird 的配布に合致）。
   CI（`.github/workflows/desktop.yml`）は**下書き**のリリースに各OSのファイルを載せ、全OSが揃ったことを
   `scripts/check-release-complete.mjs` で確かめてから公開する。揃わない間、利用者は前の版のまま（更新エラーにならない）。
   一部のOSだけ失敗したら Actions の「Re-run failed jobs」で再実行すれば、成功後にそのまま公開まで進む。
   手動実行（Run workflow）は下書きを作って確認するところまでで、公開しない。不要になった下書きは手で消す。

4. **アプリ側の更新確認**（JS・起動時サイレント or 手動ボタン）:
   ```ts
   import { check } from "@tauri-apps/plugin-updater";
   import { relaunch } from "@tauri-apps/plugin-process";
   const update = await check();
   if (update) { await update.downloadAndInstall(); await relaunch(); }
   ```
   devDep に `@tauri-apps/plugin-updater` / `@tauri-apps/plugin-process` を追加。UI はサイドバーに「アップデートを確認」ボタン、または起動時チェックを推奨。

   実装（現状）: 更新確認は Rust 側（`src-tauri/src/lib.rs`）。ヘルプメニューの手動確認は現在/最新バージョンを提示→同意後にダウンロードし、**ダウンロード進捗をトーストの進捗バー（%＋MB）で表示**（`download_and_install` の進捗コールバックを `notify_web_progress` に接続）。完了で「再起動」/「あとで」を提示。起動時のサイレント更新はメール閲覧を妨げないよう無通知のまま（進捗バーは出さない）。更新確認が失敗したときは原因を**出し分け**る（`tauri_plugin_updater::Error` の variant 別）: 「この環境向けの配布が最新リリースに無い」（`TargetNotFound` ＝ 配布ビルドが一部OSだけ失敗し `latest.json` に該当プラットフォームが欠落した状態）と、本当のネット不達（`Reqwest`/`Network` ＝「オフラインの可能性」）を区別する。以前は全失敗を一律「オフラインの可能性」と表示していた。

## OS別の配布メモ

- **macOS**: Apple Developer 証明書で `codesign` ＋ notarization しないと Gatekeeper 警告。updater は署名済みバンドル前提。
- **Linux**: **AppImage** が単一ファイルで配りやすい（当面の本命配布形態）。deb も可。
- **Windows**: NSIS/MSI。WebView2 未導入環境向けにブートストラップ同梱オプションあり。

## WKWebView（macOS配布アプリ）の描画注意

- **`backdrop-filter`/`backdrop-blur` は使わない（配布アプリでは無効化している）**。WebKit はページ上に backdrop-filter が1つでもあると合成の高速経路が崩れ、無関係な再描画（本文入力中のキャレット描画など）まで重くなる。実害: 「本文を打つともたつく／文章長に無関係／dev(Chrome)では起きず配布アプリだけ」。
- 対策: 描画前スクリプト（`layout.tsx`）が Tauri 検出時に `<html data-app="desktop">` を付与し、`globals.css` の `html[data-app="desktop"] [class*="backdrop-blur"]{backdrop-filter:none}` で配布アプリだけ blur を外す（web/dev は維持）。新たに blur 系を足すときは `data-app=desktop` 下での重さに注意。
- 関連既知事項: contenteditable は自動補正OFF必須、IME変換中は再レンダしない（`DraftEditor`/`RichEditor`）。
- **入力もたつきの実機計測HUD（`PerfHud.tsx`・普段OFF）**。`Ctrl+Alt+P` でトグル（dev/配布アプリ共通・localStorage `asanagi:perfhud` に保持）。表示: `in→frame`(input→次フレームのms)／`worst frame`(直近2秒のフレーム間隔max=カクつき)／`longtask`(対応環境のみ)。**dev(Chrome)で再現しない症状を配布アプリ(WKWebView)で測るため**に同梱。読み方: longtask大ならJS（再描画）が重い、worst frame大だがlongtask小ならレンダ/合成が重い。OFF時は計測もリスナも動かさない（コストゼロ）。

- ✅ **standalone サーバ単体起動**（:3199 で HTTP 200・Next 16）… 確認済。
- ✅ **Rust 配線**（updater ＋ サーバ起動 ＋ navigate）… `cargo check` 通過（エラー0）。
- ⚙️ **実バンドル（`tauri build`）・署名・`.data` 保存先・実機の窓遷移**… **未検証**。実ビルド環境で本書の手順を1回通して確認すること。
- ❓ **Node バイナリ同梱**（Node 不要インストーラ）… 未実装（第二版候補）。

参照: リポジトリ既存の Tauri scaffold（`src-tauri/`）、`next.config.ts`（`BUILD_STANDALONE=1` → `.next-standalone`）。
