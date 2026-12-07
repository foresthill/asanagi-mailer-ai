# デスクトップ化（Tauri）セットアップ手順

Asanagi をデスクトップアプリにする手順。設計の決定は [03 §6](03-providers-sync-native.md)（Tauri 先行）。

> **重要な前提**: Asanagi は「React UIだけ」ではなく **Node サーバ必須**（node:sqlite・googleapis・imapflow・`.data/`・AIルート）。よって Tauri の WebView だけでは動かず、**Next.js standalone サーバを Node サイドカーとして同梱**する方式を採る。本書は2段階で進める。
>
> - **Stage A**: `tauri dev` でネイティブ窓に Asanagi を表示（dev サーバに接続するだけ・packaging不要）。まずここで「窓が出る」を確認する。
> - **Stage B**: 本番バンドル（standalone サーバ＋Node をサイドカー同梱し Rust から起動）。難所。

> **現状（2026-11-09 時点・実績）**: **Stage A / B は完了し、3 OS で配布済み**。GitHub Releases に macOS（`.dmg` / `.app.tar.gz`・aarch64）、Linux（`.AppImage` / `.deb` / `.rpm`）、Windows（`.exe`）を自動アップデート付きで出している（最新 app-v0.5.3）。Node サイドカー起動・空きポート選択・`ASANAGI_DATA_DIR`・レディネス待ち→navigate・起動失敗時のログ付きエラーページ・system node フォールバックは `src-tauri/src/lib.rs` に実装済み。
> 以降の Stage A / B の記述は**再現手順のリファレンス**として残す。**Stage C（Dev ID 署名＋公証）も CI で実証済み**（2026-11-09・run 42550921528）。残るは **Stage D（mailto ハンドラ）** のみ。

出典（一次情報）:
- 前提条件: https://v2.tauri.app/start/prerequisites
- 開発 / devUrl・beforeDevCommand: https://v2.tauri.app/develop
- CLI（init / dev / build）: https://v2.tauri.app/reference/cli
- Node.js サイドカー: https://v2.tauri.app/learn/sidecar-nodejs
- サイドカー（target triple・権限）: https://v2.tauri.app/develop/sidecar

---

## Stage A — まずネイティブ窓を出す ✅ 完了（再現手順リファレンス）

### A-1. 前提ツール（初回のみ・あなたの環境）

```bash
# Xcode Command Line Tools（未導入なら）
xcode-select --install

# Rust（rustup）
curl --proto '=https' --tlsv1.2 https://sh.rustup.rs -sSf | sh
# 完了後、ターミナルを開き直すか:  source "$HOME/.cargo/env"
rustc --version   # 確認
```

### A-2. Tauri CLI を devDependencies に追加

```bash
npm install -D @tauri-apps/cli@latest
```

### A-3. Tauri を初期化（`src-tauri/` を生成）

```bash
npm run tauri init
```

プロンプトの回答（この通りに）:

| 質問 | 回答 |
|---|---|
| App name | `Asanagi` |
| Window title | `Asanagi` |
| Web assets location（frontendDist） | `../public`（暫定。Stage Bで見直す） |
| dev server URL（devUrl） | `http://localhost:3100` |
| before dev command | **空のままEnter**（dev サーバは自分で起動するため） |
| before build command | **空のままEnter** |

> `beforeDevCommand` を空にするのが肝。Tauri に dev サーバを起動させず、すでに動いている `PORT=3100 npm run dev` に **接続するだけ**にする。

### A-4. 起動して窓を確認

ターミナル1（いつも通り dev サーバ）:
```bash
PORT=3100 npm run dev
```
ターミナル2（Tauri 窓）:
```bash
npm run tauri dev
```
→ ネイティブウィンドウに Asanagi が表示されれば Stage A 成功。初回は Rust 依存のコンパイルで数分かかる。

### A-5. 生成後の微調整（任意・`src-tauri/tauri.conf.json`）
- `build.devUrl` = `http://localhost:3100`（A-3で設定済みのはず）
- `build.beforeDevCommand` = `""`
- `app.windows[0]` の `title` / `width` / `height` を調整

---

## Stage B — 本番バンドル（Node サイドカー）✅ 実装・出荷済み

方針: `BUILD_STANDALONE=1 npm run build:standalone`（＝`package.json` の `build:standalone`）で `.next-standalone/standalone/server.js` を作り、これを **Node ランタイムごと**サイドカー同梱して Rust 起動時に spawn、WebView を `http://127.0.0.1:<port>` に向ける。

**実装済みの要素（`src-tauri/src/lib.rs` / `tauri.conf.json`）**:
- **Node 同梱**: `src-tauri/binaries/node`（公式 node バイナリ・約118MB）を `bundle.resources` で同梱。node:sqlite が Node 22+ ビルトインのため pkg 化せず node 同梱。実行時に書込可能な app-data へコピーして `chmod +x`（resource dir が読み取り専用でも動くように）。bundled が動かない環境では **system node へフォールバック**（`system_node()`）。
- **server.js と node_modules の同梱**: `../.next-standalone/standalone` を resource `server/` として同梱（`bundle.resources`）。
- **`.data` の保存先**: `ASANAGI_DATA_DIR` を `app_data_dir()`（例 `~/Library/Application Support/com.foresthill.asanagi`）に設定して spawn。`server.log` もそこへ。
- **ポート**: `free_port()` で空きポートを動的選択（固定3100の EADDRINUSE 回避）。
- **レディネス**: 最大20秒 TCP 接続を待ってから WebView を `127.0.0.1:<port>` へ navigate（`localhost` の IPv6 `::1` 誤解決を避けるため 127.0.0.1 固定）。起動失敗時はログ付きの日本語エラーページを表示。
- **自動アップデート / ヘルプメニュー**: `tauri-plugin-updater` で起動時バックグラウンド更新＋手動確認、ヘルプメニューからログフォルダを開ける。

**出荷実績**: GitHub Releases に macOS/Linux/Windows を配布（最新 app-v0.5.3・自動アップデート付き）。

> 旧 docs では「次の山場（未確定）」としていたが、上記の通り実装・配布済み。OAuth リダイレクト（Gmail コールバック）は現状 localhost 前提のまま動いているが、配布環境での挙動は継続確認対象。

---

## Stage C — コード署名＋公証（macOS 配布）✅ CI で実証済み（2026-11-09）

配布した `.app`/`.dmg` を他の Mac で Gatekeeper 警告なしに開けるようにする。
**Developer ID Application 証明書での署名時は公証（notarization）が必須**。

> **到達状況**: **本番の署名＋公証は CI（`.github/workflows/desktop.yml`）で自動実行**し、run `42550921528` で `Notarizing Finished with status Accepted` → `Stapling app...` を確認済み（3 OS 全 success）。ローカル `tauri build`（C-3）は手元検証用のリファレンス。必要な GitHub Secrets は6つ（下記 C-5）。

出典（一次情報）:
- Tauri v2 macOS 署名: https://v2.tauri.app/distribute/sign/macos/
- Hardened Runtime: https://developer.apple.com/documentation/security/hardened_runtime
- notarytool: https://developer.apple.com/documentation/security/customizing-the-notarization-workflow

### C-1. 前提（あなたの環境）

- Apple Developer Program 加入済み、`Developer ID Application: …` 証明書が keychain にある
  （確認: `security find-identity -v -p codesigning`）。
- Xcode 同梱の `notarytool` が使える（`xcrun --find notarytool`）。
- 公証用の **App 用パスワード**（通常のApple IDパスワードではない）を
  https://appleid.apple.com → サインインとセキュリティ → App用パスワード で発行しておく。

### C-2. このリポジトリで入れてある設定

- `src-tauri/tauri.conf.json` → `bundle.macOS.signingIdentity` に Developer ID を設定済み。
  `hardenedRuntime` は Tauri 既定で true（公証の必須要件）。
  ※ 別マシン/CI では環境変数 `APPLE_SIGNING_IDENTITY` で上書きできる。
- **同梱 node の再署名**: 公式 node は `Developer ID Application: Node.js Foundation` 署名だが
  `com.apple.security.get-task-allow=true`（デバッグ用 entitlement）が付いており、これは
  **公証で弾かれる**。そこで `beforeBuildCommand` で `scripts/sign-mac-sidecar.sh` を実行し、
  `src-tauri/entitlements-node.plist`（JIT/メモリ/library-validation は残し get-task-allow だけ除外）で
  **自分の Developer ID に再署名**する。macOS 以外・証明書が無い環境では自動スキップ（従来のアドホックビルドは壊れない）。

### C-3. 署名＋公証ビルドの流し方

> dev サーバ（:3100）を**止めてから**。`tauri build` は `next build` を走らせるため稼働中 dev と競合する。

```bash
# 公証用の資格情報（App用パスワードは自分のシェルで export。リポジトリに書かない）
export APPLE_ID="あなたのAppleID@example.com"
export APPLE_PASSWORD="xxxx-xxxx-xxxx-xxxx"   # App用パスワード
export APPLE_TEAM_ID="M836YTN2FQ"

# 署名＋公証つきビルド
npm run tauri build
```

- 署名は keychain の証明書で自動的に行われる（`APPLE_CERTIFICATE`/`_PASSWORD` はCIで .p12 を使う時だけ）。
- 公証は上記3変数があると `tauri build` が自動で `notarytool submit` → stapling まで行う。
- App Store Connect API キー方式を使う場合は `APPLE_API_ISSUER` / `APPLE_API_KEY` / `APPLE_API_KEY_PATH`。

### C-4. 検証（実機・配布前に必ず）

```bash
APP=src-tauri/target/release/bundle/macos/Asanagi.app
codesign --verify --deep --strict --verbose=2 "$APP"   # 署名の整合
spctl -a -vvv -t exec "$APP"                            # Gatekeeper 評価（accepted + Notarized になるか）
xcrun stapler validate "$APP"                           # 公証チケットが貼られているか
# 同梱 node に get-task-allow が残っていないこと
codesign -d --entitlements - --xml "$APP/Contents/Resources/.../node" 2>/dev/null | grep get-task-allow && echo "NG" || echo "OK"
```

**実証結果（2026-11-09・CI run 42550921528）**:
- macOS が **Developer ID 署名 → 公証 → staple** まで成功（`Notarizing Finished with status Accepted` / `Stapling app...`）。3 OS 全ジョブ success。
- 旧「Tauri がバンドル時に同梱 node を再署名し直すか」の未確認点は**解消**: Tauri は node を上書きせず、`sign-mac-sidecar.sh` の Dev ID 署名（get-task-allow 除去・timestamp・hardened runtime）がそのまま公証を通った。

### C-5. CI（desktop.yml）での署名＋公証 — 必要 Secrets と踏んだ地雷

**GitHub Secrets（6つ・Tauri v2 公式準拠 https://v2.tauri.app/distribute/sign/macos/ ）**:
`APPLE_CERTIFICATE`（Developer ID **Application** の .p12 を base64）, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`（App用パスワード）, `APPLE_TEAM_ID`。

**到達までに踏んだ地雷（再発防止）**:
1. **証明書の取り違え**: `APPLE_CERTIFICATE` に「**Apple Development**」証明書を入れると `certificate ... does not match provided identity` で失敗。**「Developer ID Application」**の .p12（秘密鍵付き）を書き出して base64 化する。
2. **取り込み順序**: Tauri は証明書を beforeBuildCommand の**後**に取り込むため、beforeBuildCommand の `sign-mac-sidecar.sh` が証明書を見つけられず node がアドホックのまま → 公証が `secure timestamp` / `hardened runtime` エラーで **Invalid**。対策: CI では **tauri-action の前に** `apple-actions/import-codesign-certs@v7` で取り込む（desktop.yml 実装済み）。tauri-action には `APPLE_CERTIFICATE` を渡さない（二重取り込みで identity 曖昧化を回避）。
3. **`secrets` は step の `if:` で使えない**（`Unrecognized named-value: 'secrets'` で workflow invalid）。`if: startsWith(matrix.platform, 'macos')` のように platform 判定のみにする。

---

## Stage D — mailto ハンドラ（朝凪を「既定メール」にする）

**狙い**: 他アプリの「メールで開く」や Web ページの `mailto:` リンクを押したとき、Mail.app ではなく **朝凪の作成画面**が開くようにする。Claude Desktop の「メールで開く」もこれで朝凪に流せる。

### D-1. 調査で確定した事実（2026-11-09・実機確認）

- **macOS の仕組み（✅実機確認）**: `mailto:` は OS の「既定メールリーダー」に routed される。このMacでは `LSHandlers` に mailto の上書きが無く、`Mail.app`（`CFBundleURLSchemes=[mailto]` + `LSIsAppleDefaultForScheme=true`）が既定。アプリが Info.plist で `mailto` を宣言すれば「既定メール」候補に並び、**ユーザーが手動で既定に設定**できる（Spark/Outlook/Thunderbird と同じ）。macOS は**既定ハンドラの実行時登録を許さない**＝強制設定は不可、ユーザー操作が必須（Apple仕様）。
- **Claude Desktop「メールで開く」= `mailto:`（✅実機確認）**: 既定が Mail.app の状態で Claude Desktop の「メールで開く」を押すと、Mail.app が宛先・件名・本文入り（prefill）で起動した。したがって `mailto:` を発行している。→ 朝凪を既定メールにすれば、同じ押下で朝凪が開く。
- **Tauri v2 側（✅公式ドキュメント確認）**:
  - `bundle.macOS.infoPlist`（別 plist を merge）で **`CFBundleURLTypes` に `mailto` を宣言**し、アプリを mailto ハンドラにできる。
  - deep-link プラグイン（`plugins.deep-link.desktop.schemes` に `"mailto"`）＋ JS `onOpenUrl` / Rust `app.deep_link().on_open_url(...)` で、開かれた `mailto:…` URL を実行時に受け取れる。
  - 注意: 「実行時のスキーム登録は macOS 不可」「アプリは `/Applications` 配下に居る必要」。

出典（一次情報）:
- Tauri v2 Deep Linking（schemes / onOpenUrl / macは実行時登録不可・/Applications要件）: https://v2.tauri.app/plugin/deep-linking/
- macOS URL スキーム宣言（CFBundleURLTypes）: https://developer.apple.com/documentation/bundleresources/information-property-list/cfbundleurltypes

### D-2. 前提（この Stage に入る条件）

- **Stage B（本番バンドル）が通っていること**。mailto ハンドラは「インストールされた実アプリ」でしか機能しない（`tauri dev` の窓では既定メールになれない）。
- 署名済みアプリ（Stage C）だと配布先でも素直に既定に設定できる。

### D-3. 実装に必要なもの（Stage B 後に着手）

1. **`src-tauri/Info.plist`（merge用・新規）**に `CFBundleURLTypes` を追加（`CFBundleURLSchemes = [mailto]`）。`tauri.conf.json` の `bundle.macOS.infoPlist` でこの plist を指すか、既存の infoPlist に merge。
2. **deep-link プラグイン**を導入し、`plugins.deep-link.desktop.schemes` に `"mailto"` を追加。capabilities に deep-link 権限。
3. **受信ハンドラ**: `onOpenUrl` で受けた `mailto:foo@example.com?subject=...&body=...` を**パース**（to / cc / bcc / subject / body、`%` デコード）し、朝凪の**作成画面を開く**（既存の作成タブに宛先・件名・本文をプリフィル）。既存の「ワークタブ化」（PR#323）に流し込む形が自然。
4. **既定設定の導線**: 初回起動時などに「朝凪を既定メールにしますか？」の案内（macOS は強制不可なので、システム設定 or Mail.app の「デフォルトのメールアプリ」で選んでもらう）。

### D-4. 未検証・残課題（実装時に実機で詰める）

- deep-link プラグインが `"mailto"`（標準スキーム）を**desktop で受けられるか**は、プラグインの docs に標準スキームの明記が無い（カスタムスキーム例が中心）。`CFBundleURLTypes` での宣言＋Apple Event (`kAEGetURL`) 経由で `onOpenUrl` が発火する想定だが、**実アプリで要確認**。発火しない場合は Rust 側で `kAEGetURL` を直接ハンドルする代替を検討。
- `mailto` の本文長・改行・日本語の `%` エンコードの取りこぼし（パーサの堅牢性）。
- 「既定メール」にした状態で、通常の Web リンクの `mailto:` も全部朝凪に来る（意図通りだが、ユーザーに説明が要る）。

## Stage E — リモートオリジンからの invoke（添付保存・外部リンク）✅ 実装済み（ハマりどころ）

本体画面は Node サイドカーから `http://127.0.0.1:<port>` で配信される **リモートオリジン**。Tauri は既定ではローカルコンテンツにしか自作コマンド（`#[tauri::command]`）の invoke を許可しないため、**この画面からの invoke が「無言で無反応」になる**のが繰り返しハマる点（過去2回: 添付の保存ダイアログ無反応 → 本文リンクがブラウザで開かない）。

### E-1. 自作コマンドをリモートオリジンに許可する

- `src-tauri/capabilities/remote.json`: `remote.urls` に `http://localhost:*` と `http://127.0.0.1:*`、`permissions` に `allow-app-commands` を入れる。
- `src-tauri/permissions/app-commands.toml`: `allow-app-commands` の `commands.allow` に自作コマンド名を列挙（`save_file_dialog` / `save_file_to_dir` / `pick_folder` / `open_external` / `rebuild_menu`）。**新しい自作コマンドを frontend から invoke するなら、必ずここに追記**しないと runtime authority に弾かれる。
- 切り分け目印: 起動ごとに frontend が `invoke("rebuild_menu")` を呼び、成功するとアプリログ（`~/Library/Logs/<identifier>/asanagi.log`）に `native menu rebuilt in lang = ...` が出る。これが出ていれば「リモートオリジンからの invoke 経路自体は生きている」と判断できる。

### E-2. メール本文（HTML）のリンクを OS ブラウザで開く

本文は **サンドボックス iframe（`sandbox="allow-same-origin"`・allow-scripts 無し＝メールの JS は実行しない）** で描画する。クリック傍受の要点:

- `allow-same-origin` があるので、親から `iframe.contentDocument` にクリックリスナーを張れる（本文高さ合わせ `fit()` も同じ経路）。
- リスナーは **キャプチャ段階**（`addEventListener("click", handler, true)`）で登録する。**バブル段階だと、WKWebView がアンカーの既定動作（`target=_blank` の新規ウィンドウ要求＝デスクトップでは無反応）を先に処理してしまい、クリックがリスナーまで届かず `open_external` が一度も呼ばれない**（＝「HTML表示だとリンクが開かない」の原因）。
- `<base target="_blank">` は付けない。`sandbox` に `allow-popups` も付けない（競合する既定動作を無くし、メールにポップアップを開かせない硬化）。キャプチャで `preventDefault` してから `open_external`（デスクトップ）／`window.open`（ブラウザ）へ明示的にルートする。
- 実装: `src/components/mail/HtmlMailView.tsx`。成功時はアプリログに `open_external: launched /usr/bin/open for <URL>`。
