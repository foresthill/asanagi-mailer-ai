# Asanagi タスクバックログ

開発中に挙がった「あとでやる」を1つずつ積む場所。着手したら `[ ]`→`[x]`、関連PRを併記する。

> **PII注意（このリポジトリは public）**: `.data/` 由来の実在の宛先・本文・ファイル名を書かない。
> 例が要るときは必ず架空値（`山田太郎` / `◯◯市役所 □□課` / `発注書_サンプル.pdf` / `example.com`）。

---

## 添付ファイルまわり（2026-12-23 要望）

- [x] **添付のプレビュー表示（ダウンロードと併設）** — PR #573。`AttachmentPreview.tsx` を新設（300行ルールで分割）。チップのクリックで画像/PDF をアプリ内モーダル表示、プレビュー対応チップには末尾に DL アイコンを併設（**両方出す**）。取得は既存 `GET /api/emails/{id}/attachment/{attId}`（blob）を流用し object URL で表示（端末キャッシュしない＝local-first維持）。Esc/背景クリックで閉じる。
  - 実機フィードバック反映（2026-12-24・PR #576）: **WKWebView は PDF blob を iframe 表示できず真っ白**と確定。対応: デスクトップのPDFは「このアプリ内では表示できません＋ダウンロード」placeholderを即出し（取得もしない＝真っ白＆無駄取得を回避）。さらに**チップのPDFは desktop では preview せず即ダウンロード**（`canPreviewInline`）。画像はインライン表示のまま。取得**タイムアウト(20s)**＋モーダル内エラー表示。
  - 次段（別PR候補）: デスクトップPDFの「既定アプリで開く」（temp保存＋`open_path`）。

- [x] **ダウンロード直後に「開く」を出す** — PR #572。自己完結の `open_path`（open/xdg-open/start・capability追加不要）＋保存後「開く/閉じる」ネイティブダイアログ `notify_saved_with_open`。desktop+Saveダイアログ時に表示。⚠️ 実機は配布ビルドで要確認。
  - **不具合修正（2026-12-24・PR #576）**: 保存は成功しているのに「ダウンロードに失敗しました」が出る偽エラーを修正。保存(`saveOne`)と保存後の通知(`notifySaved`→`notify_saved_with_open`)を分離し、通知が失敗しても**保存成功を失敗として報告しない**（通知失敗時は成功トーストにフォールバック）。あわせて**空アラート（無言のAsanagi）根絶**（`fetchBlob`/alertを必ず非空日本語メッセージ化）。
  - [ ] 要調査（配布ビルドで）: `notify_saved_with_open` が実際に投げている／ネイティブ「開く」ダイアログが出ているかをログで確認（updaterは同じ `.show()` で動作しているため原因未確定）。原因次第で `open_path` 常設化や main-thread dispatch 等を検討。

- [x] **保存メッセージを「実際に保存したファイル名」で出す** — PR #572。`save_file_dialog` の戻り値を `bool`→`Option<String>`（実パス）に変更し、basename を表示（Saveダイアログで改名した名前が出る）。direct-save/ブラウザも実名トースト。

- [x] **一括ダウンロードに進捗＋キャンセル／誤爆ガード** — 多数添付（例: 20件超）で「全てダウンロード」を誤爆すると保存ダイアログ/ファイルが大量に連続する地獄だった。`AttachmentList.tsx`: 一括保存/zipに「保存中 n/総数」の進捗と「全てキャンセル」を追加（`cancelRef` をファイル間でチェック）。5件以上は実行前に「N件を保存します。よろしいですか？[実行/やめる]」の**アプリ内確認**を挟む（native `confirm()` はWKWebViewで不確実なので使わない）。zipは中断時に部分zipを保存しない。⚠️ 未検証: 実データでの一括保存（実添付＝PIIに触れず静的確認のみ）。tsc/eslint ✅。

- [ ] **添付の多いメールは開くのが遅い → 逐次/遅延読み込み（IMAP）** — 2026-12-23 報告（20件超の添付で開くのに時間がかかる）。原因: IMAP の `get()` が `source: true` で**メッセージ全体（全添付の本体bytes）**を取得→`simpleParser` で全部パースしてから本文＋添付一覧を出している（`imap.ts:499/505`）。一覧表示に必要なのはメタ（ファイル名/サイズ/MIME）だけなので、`bodyStructure` からメタを組み立て、本文は text/html パートだけ取得、添付bytesはダウンロード/プレビュー時に遅延取得（＝既存の on-demand 経路）に寄せれば、開く速度が添付サイズに依存しなくなる。Gmail は `attachmentId` 方式で既に遅延の見込み（主にIMAPの最適化）。要: 実IMAPでの検証（部分フェッチの取りこぼし注意・#507の部分取得と整合）。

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
- [ ] **（検討・低優先）プレーン表示でインライン画像が出ない** — 2026-12-23 観察。本文の貼り付け/インライン画像はリッチ(HTML)表示では出るが（`HtmlMailView`・`cid`→data URL化）、プレーン表示（`QuotedText`）はtext/plainに落とすため構造上出ない＝仕様。必要ならプレーン時も「画像◯枚」サムネor添付チップを出す等を検討（プレーンに画像を戻すのではなく導線を足す形）。
