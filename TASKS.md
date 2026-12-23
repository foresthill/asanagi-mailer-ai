# Asanagi タスクバックログ

開発中に挙がった「あとでやる」を1つずつ積む場所。着手したら `[ ]`→`[x]`、関連PRを併記する。

> **PII注意（このリポジトリは public）**: `.data/` 由来の実在の宛先・本文・ファイル名を書かない。
> 例が要るときは必ず架空値（`山田太郎` / `◯◯市役所 □□課` / `発注書_サンプル.pdf` / `example.com`）。

---

## 添付ファイルまわり（2026-12-23 要望）

- [ ] **添付のプレビュー表示（ダウンロードと併設）**
  - いま: `src/components/mail/AttachmentList.tsx` はチップ＝クリックでダウンロードのみ。
  - やること: チップに「プレビュー」導線を足し、画像 / PDF をアプリ内モーダルで表示。**ダウンロードは残す**（両方出す）。
  - 取得は既存の `GET /api/emails/{id}/attachment/{attId}`（blob）を流用し object URL で表示。
  - 要検証 ⚠️: ブラウザ(dev)は object URL + `iframe`/`img` で容易。ただし **Tauri の WKWebView で PDF の blob 表示が効くかは未検証**（効かなければ一時ファイルに書き出して OS 既定アプリで開く等の代替）。画像は表示できる見込み。

- [ ] **ダウンロード直後に「開く」を出す**
  - いま: 保存後はトースト文言のみ（`AttachmentList.tsx` の `download()` → `toast("…を保存しました")`）。
  - やること: 保存完了通知に「開く」アクションを付け、押すと保存先ファイルを OS 既定アプリで開く。
  - 必要: Tauri 側に「パスを開く」コマンド（`@tauri-apps/plugin-opener` 等、導入可否を要確認）。トースト（`asanagi:toast`）はアクションボタン非対応のため、アクション付きトーストか小さなネイティブダイアログへ拡張。

- [ ] **保存メッセージを「実際に保存したファイル名」で出す**
  - いま: `download()` のトーストは元の `att.filename` 固定。Save ダイアログで名前を変えても元名のまま。
  - やること: 保存ダイアログが返す実パスの basename を使い `「<実ファイル名>」を保存しました` と出す。
  - 必要: `src-tauri/src/lib.rs` の `save_file_dialog` コマンドの戻り値を `bool` → 保存パス `String`（キャンセル時は空 / null）に変更し、`AttachmentList.tsx` の `saveBlob`/`download` を実名ベースに。`save_file_to_dir` は既にパスを返す。
  - 関連: 上の「開く」もこの戻り値（保存パス）を使う。まとめて実装すると綺麗。

---

## エディタ / IME（2026-12-23 報告）

- [ ] **サードパーティ/開発中IMEで日本語入力すると本文が崩れる**（`src/components/mail/tiptap/RichEditor.tsx` ほか）
  - 現象: 開発中の IME で変換中にエディタの文字が崩壊・混入する。**macOS ことえりでは再現しない**。あわせてエディタが重く、画面更新に引っかかりがある。
  - 既知の下地: RichEditor は「変換中に `setContent` すると変換中テキストが消える」ため compositionend まで適用を遅延するガードを持つ（`RichEditor.tsx:218-241`）。IME 確定 Enter の誤爆対策は `tiptap/imeEnter.ts`。
  - 仮説 ⚠️（未検証・該当IMEでの実機再現が必要）: 遅い IME ほど変換ウィンドウが長く、**ガードされていない経路の再描画/書き戻し（`onUpdate` ごとの親再レンダや setContent 以外のstate反映）が変換中に差し込まれ**て崩れる。ことえりは確定が速く窓が短いので踏みにくい。
  - 「重い/画面更新に問題」はツールバーの `backdrop-blur`（`RichEditor.tsx:289`）等 WKWebView の描画コストも疑わしい（既知: [[asanagi-wkwebview-editor]] の backdrop-filter 仮説・#533）。IME 崩壊と重さは別要因の可能性もあるので切り分ける。
  - 調査方針: ①該当IMEで compositionstart/update/end と React 再レンダ/`onUpdate`/`setContent` の発火順をログ化 → ②変換中は親state反映・装飾更新も止める（Enterガードと同様に composing 中はガード）→ ③重さは backdrop-blur 無効化で体感変化を確認。

---

## その他（この作業中に挙がったもの）

- [x] **更新確認エラーの原因別出し分け** — 実装済 / PR #570。`TargetNotFound`（該当 OS 向け配布欠落）と本当のオフライン（`Reqwest`/`Network`）を区別。以前は全失敗を一律「オフラインの可能性」と表示していた。
- [ ] **（提案）配布ビルドが一部 OS で失敗/キャンセルのとき、不完全なリリースを「Latest」公開しない** — 2026-12-23 に v0.5.85 で macOS ジョブが cancelled のまま Latest 公開され、`latest.json` から `darwin` が欠落 → mac の自動更新が誤「オフライン」表示になった。`.github/workflows/desktop.yml` で全マトリクス成功を確認してから release を latest にする（or 失敗時は draft のまま）等のガードを検討。
