# TASK — 朝凪 作業バックログ

作業中に挙がった改善・不具合を積む場所。完了したら `[x]` にして PR 番号を添える。
設計の正は `docs/`、合意は `AGENTS.md`。ここは「次に何をやるか」の優先順位つきメモ。

更新: 2026-12-04（#496/#497/#498 マージ済。**だが配布中の v0.5.55=#493 ビルドは #497 より前**＝実機では「止まらない／中止=全リセット」が未修正のまま＝要・新ビルド。さらに「本文完成なのにスピナー永久回転」の根治を別PRで実装（fix/20261204-ai-draft-usage-close）。引用折りたたみの存在感UX=B4で定義。#507 で IMAP受信箱の凍結＝一覧が全文50通DLで20-53秒→タイムアウトを根治=要・新ビルド）
前回: 2026-12-03（v0.5.55 配布: #491 パネル内相談＋#492 受信箱保持。判定モデルを qwen2.5:7b に修正。Bcc 下書き再開消失バグ修正。D1=本文リンクが開かない件として定義）

---

## P0 — 通常使用に直結（最優先）

### I. IMAP 受信同期

- [x] **I1. IMAP受信箱が特定日で凍結（新着が取り込まれない）を根治 (#507)** ※2026-12-04
  - 症状（v0.5.55 実機報告）: IMAPアカウントの受信箱が止まり新着が出ない（「メールが消えた」ように見える）。Gmailは正常。
  - 原因（実測で確定）: `list()` が一覧更新のたびに**最新50通の生メール全文(`source`)**を取得。共有IMAPホストでは1回 **20〜53秒**かかりソケット/接続が破綻→imapflow `"Command failed"` or socket timeout→古いキャッシュにフォールバック→凍結。本文・インライン画像(base64)・添付まで毎回50通ぶん落とすのが重さの正体。Gmailは高速APIのため無傷。
  - 修正: 一覧はスニペット＋添付有無しか使わないため `source:true` → `source:{start:0,maxLength:64KB}`（先頭だけ部分取得）。添付有無は切り詰めた source で末尾パートが見えないため `bodyStructure` から判定（`hasAttachments()`）。全文・HTML・添付は従来どおり開いたとき `get()` で取得（list=軽量/本文=遅延の定石）。全listフォルダ(inbox/archived/sent/trashed)に効く。
  - 検証（実サーバに読み取り専用で再現・書込/送信なし）: 最新50通取得 **20〜53秒→2.56秒**／日本語スニペット(ISO-2022-JP含む)正常デコード／添付検出 bodyStructure 経由で正常／`tsc`=0・`eslint`=0。⚠️ dev:3100 の node:sqlite 不具合でアプリ内 `list()` 実走は未検証（取得・デコード・添付判定の各要素は実サーバ検証済み）。⚠️ **要・新ビルド**（プロバイダ層修正は配布しないと実機に届かない）。
  - データ損失なし（サーバ・ローカルDB 全通保持を確認）。穴は横断基準日以降の34通のみ＝修正版の最新50通取得で次回更新1回で全復旧（catch-up不要）。
  - 残（別対応）: 検索の全文取得(`searchAll` の `source:true`)／IMAP差分同期(UID/CONDSTORE・IDLE)は docs/03 の目標設計どおり別課題。

### A. エディタ／本文

- [x] **A1. 入力もたつき根治：引用を編集領域から出す**（#486・v0.5.53／⚠️WKWebView実機の体感は配布版で要確認）
  - 原因: 返信の編集領域(tiptap)に引用スレッド全文が入り、`SingleDocument`（全体で1段落）のため巨大単一段落になって WKWebView が打鍵ごとに再レイアウト。`ReplyComposer.tsx:354 withQuote` / `DraftEditor.tsx:43`。
  - 方針: 編集領域は返信文だけ → 引用は下に **折りたたみ read-only** 表示 → 送信時にコードで再結合。引用の編集トグルは**付けない**方向（引用を変えるタイミングは無いし、変えると害）。
  - 影響範囲: `outgoing()` / 送信・予約・自動保存・失敗退避 / `splitQuotedDraft` 依存（review・translate・recordWritingSample・openConfirm）/ forward（引用の上に note）/ rich mode / AI下書きストリーム / 下書き再開時の head/quote 再分離。要・慎重検証。
- [x] **A2. 「引用部分は添削できません」の誤判定** — **A1(#486)で構造的に解消**（引用が編集領域から消え、選択は必ず自分の本文）。再発すれば再オープン。
- [x] **A3. `.data/drafts.json` 肥大（16MB）— 原因特定＋再発防止 (#489)**
  - 真因（当初仮説と違う）: 本文(body)ではなく **1件の返信下書きの `html` フィールドが 14.95MB**。返信の html は元メール実HTMLを blockquote 内に丸ごと持ち、画像(data:base64)込みで肥大。6件中1件（2026-08-21 の放置下書き）だけでファイルのほぼ全量。
  - 修正: **下書き保存から `html` を除外**（送信時に buildHtml で再構築するので不要）。代わりに軽い `htmlSend: boolean` だけ保持し、再開時のトグル既定を復元。全保存経路（手動/autosave/送信失敗退避）＋ルートで html を遮断。検証: html付きPOST→保存0件、画像HTMLメール返信autosave=1.7KB。
  - ⚠️ **既存の16MBファイルは別途クリーンアップ要**（既存下書きは再保存時に縮む／放置1件は手動削除 or 一括strip）。ユーザー判断待ち。
- [x] **A4. AI下書きの途中ストールで無限スピナー＆中止=全リセットを修正 (#497・CI中)**
  - 症状（v0.55 報告）: AI返信/新規の下書きが「一生終わらない」ことがある（3回に1回成功＝当たり外れ）／「中止」で本文が全リセット。
  - 原因: 安全網タイマが TTFT（最初の1トークンまで）専用で、初回トークン到着後は無タイムアウト → オンプレ弱モデルの途中ストールで `reader.read()` が永久待ち。中止時は catch で無条件に定型文へ上書きしていた。
  - 修正: TTFT→IDLE の無進捗タイマ（`armIdle`・`AI_DRAFT_IDLE_TIMEOUT_MS=30s`・進捗ごとリセット）を `runAiDraft`（返信）/`composeFromBrief`（新規）両方に。中止/タイムアウト/エラー行でも受信済み本文(`got`)は保持（返信側の無条件上書きを撤去）。サーバ `/api/ai/reply`・`/api/ai/compose` の `streamObject` に `abortSignal: req.signal`。
  - 検証: tsc=0/eslint=0・サーバ切断スモーク無エラー・実機(:3100)で新規生成→中止→本文保持を目視。⚠️実ストール時のIDLE発火はロジック検証のみ。
  - 関連: 下記 C4 の「停滞検知」のうち**ストリーミング経路(reply/compose)は本件で対応**。残は非ストリームの `/api/ai/suggest`。
- [ ] **A4-2. 「本文は完成しているのにスピナーが永久回転」の根治 (fix/20261204-ai-draft-usage-close・PR)**
  - 症状（v0.55 実機・AIで全員に返信）: 本文が全部描画されても「AIが返信を下書きしています…」が回り続ける。中止も効かない（＝v0.55 は #497 未搭載）。
  - 真因（特定）: サーバ `/api/ai/reply`・`/api/ai/compose` が `done:true` 送信後に **`await result.usage`（使用量集計）でブロックしてから** `controller.close()` していた。弱/オンプレモデルは usage が返らずハング→ストリームが閉じない→クライアント `reader.read()` が永久待ち→本文完成でもスピナー継続。#497 の IDLE タイマ(30s)では「完成しているのに最大30秒」待つ無駄が残る。
  - 修正: (1) サーバ＝usage ログを **fire-and-forget**（`void result.usage.then(log).catch()`）にして close を塞がない（reply/compose 両方）。(2) クライアント＝`done:true` 行を受けた瞬間に無進捗タイマを止めて読み取りループを break（クローズ待ちしない・`runAiDraft`/`composeFromBrief` 両方）。
  - 検証: tsc=0 / eslint=0。⚠️ 実機での「永久回転解消」は**新ビルドが要る**（現行配布 v0.5.55 には #497 すら無い）。
  - ⚠️ **配布が要**: #497＋A4-2 を実機に届けるには v0.5.56 の版上げ＋desktop ビルドが必要（ユーザー確認後）。
- [ ] **A5. 打鍵もたつきの残因＝メモリ常駐量：一覧APIから巨大HTMLを外す (fix/20261204-list-drop-html・PR)** ※2026-12-04
  - 切り分け済: (1)エディタ内部は最適化済（`DraftEditor` `shouldRerenderOnTransaction:false`＋150ms debounce＋単一段落）。(2)再レンダ経路も除外（`ReplyComposer` は打鍵stateを `MailApp` へ上げない＝打鍵で300件リストは再レンダされない）。(3)残る有力機序は **WKWebView 単一スレッドの GC ポーズ／メモリ圧**（「数秒固まる」は定常ジャンクでなくブロッキングポーズと整合）。
  - 事実: デスクトップDBの `html` 列は全体 58MB（最大1件5.9MB）。一覧(`/api/emails` 最大300件)は html を**使わない**のに毎回返しクライアント状態に常駐していた（`MailApp` は `email.html` を読まない＝`.html`参照は `htmlSend` のみ）。
  - 修正: `/api/emails` の全返却経路が通る `tag()`(route.ts:30) で `html:undefined`。body はcache-first即時描画・検索に要るので残す。reader は `/api/emails/[id]` 全取得・thread は別フェッチなので無影響。
  - 検証: tsc=0 / eslint=0。⚠️ 打鍵もたつき改善＝実機未検証（GCポーズ因果は推論。ユーザーは「メモリ不足警告は気にしない」＝警告自体は許容、改善になるなら可）。要・新ビルド。

### B. 選択 → 指示（添削）の UX

- [x] **B1. 選択が解除される** (#488): 原因は「フォーカスを失った contenteditable のネイティブ選択をブラウザが隠す」こと。選択範囲を PM の inline Decoration (`.draft-sel`) で描画し、入力欄にフォーカスしても見え続けるように。`tiptap/persistentSelection.ts`。
- [x] **B2. 選択ハイライトを綺麗に** (#488): テーマ accent 色（`color-mix 26%`）＋ネイティブ `::selection` も accent に統一。
- [ ] **B3. 選択→指示フロー全体の磨き込み**（B1/B2は解消。残: 選択アクションバーの文言/配置、複数回指示の履歴など細部）。
- [x] **B4. 引用（返信分・これまでのやりとり）が「切れた/消えた」ように見える不安を解消 (fix/20261204-quote-fold-visibility・PR)** ※2026-12-04 ユーザー報告
  - 症状: プレーン返信時、A1(#486)で引用を編集領域の外に **既定で畳んで** 置いた（`ReplyComposer.tsx` `showQuote=false`、トグル「引用（元のメッセージ）を表示」）。畳まれていると本文が途中で**切れたように見え**、「あれ！？返信分（引用部・これまでのやりとり）が無い！」と不安になる。特にエンジニアは全ログを見たい。
  - 事実確認済（欠落ではない）: 畳んでいるだけで、送信時に `outgoing()` が `withQuote(head)`／`buildHtml(head)` で引用を本文へ**必ず再結合**する（`compose.ts quoteOriginal` ＝ 返信対象メッセージ全文を Gmail 式に引用。相手が含めた過去チェーンも内包。スレッド全体の「これまでのやりとり」は AI 下書きには `init.history` として別途渡すが、引用ブロックは返信対象1通ぶん）。
  - ✅ 実装: 畳み時のトグル文言を「**引用あり・送信時に付きます · N行**」（`composer.quote.attached`＋行数＋`linesSuffix`・4言語 ja/en/fr/zh）に変更＝欠落でなく「畳んでいる・送信時に付く」と明示。さらに**先頭1行のゴースト表示**（`>` 剥がし・空行スキップ・80字cut・左罫線）で中身の存在を可視化。文字色を `text-fg-subtle`→`text-fg-muted` に上げて視認性改善。`ReplyComposer.tsx` 引用トグル周辺＋`i18n.tsx`。
  - 検証: tsc=0 / eslint=0。ゴースト/行数ロジックを node で単体確認（5行・先頭実テキスト・引用記号剥がし）。⚠️ **実機での見た目は未確認**＝dev:3100 が node:sqlite の Turbopack external 読み込み失敗（`require is not defined`）で db 系ルート全滅→一覧が開けずコンポーザまで到達できない（**本変更と無関係・pre-existing**）。視覚確認は次ビルドで。
  - 優先度: UXポリッシュ（B3と同系統）。

### C. 一覧／ワークタブ

- [x] **C-tab1. 作成タブ往復で受信箱が元に戻る不具合 (#492・v0.5.55)**
  - 原因: 作成(compose)タブを前面にすると一覧＋本文ブロックを `!composerActive` で条件レンダリングしており、`EmailList` がアンマウント→戻すとスクロール位置等がリセットされていた（`MailApp.tsx`）。
  - 修正: アンマウントせず CSS の `hidden`(display:none) で隠すだけに変更。受信箱は最新のまま保持し、中身だけタブで切替。classic/geek 両レイアウトに適用。実機確認済。
- [x] **C-tab2. メールを開いたとき本文ペインの更新中が分からない／前のメールが残って見える（ローディング表示を追加）** ※2026-12-04 ユーザー報告・ローディング表示を実装（別PR・CI中）
  - 症状: TODO からメールをクリック→一覧は切り替わったが、**本文ペインが前のメールのまま更新されない**ように見えた（再取得が遅い/失敗気味の間、旧本文が残る）。
  - 要望（最優先・これだけでも可）: **更新中（ローディング）であることが分かる表示**（本文は出したままでよい・どこかにバー/スピナー/ゲージ）。
  - 原因（特定済）: `selectEmail`（`MailApp.tsx`）はキャッシュ→ライブ再取得の2段で本文を差し替えるが、**本文ペイン全体の“取得中”インジケータが無かった**（スピナーは `EmailReader.tsx` のスレッドメタ部分だけ）。再取得が遅い/失敗すると旧本文が残ったまま＝「更新されない」ように見える。
  - 実装: `MailApp` に `readerLoading` フラグ、`selectEmail` 開始でON・完了でOFF（supersede は token で無視）。`EmailReader` 上端に不定長バー（`globals.css @keyframes reader-indeterminate`、aria-label `reader.loading`「本文を更新中…」4ロケール）。旧本文は保持したまま差し替え。実機(:3100)でバー出現→消滅を監視で確認。
  - 残: 「**本当に更新されない**ケース」（anchorId 解決失敗・エラー時の挙動）は未調査。再現したら別途。
- [x] **C-search. 検索結果に「どのメールのどの文言に当たったか」を必ず見せる (fix/20261204-search-match-preview・PR #500)** ※2026-12-04 ユーザー報告
  - 症状: 昔のURLを検索しても、プレビューが本文冒頭のままで一致語（探しているURL）がどこに当たったか分からない。「本文」バッジは出るのにスニペットに一致語が無い。
  - 原因（実データで確証）: `previewFor`（`email-list/shared.tsx`）が (1) 一致語の手前に40文字の文脈を付け、1行 `truncate` で一致語が右へ押し出され見切れ（日本語は字幅広く先頭40字で視界が埋まる）。(2) 「スニペットに含まれる＝表示済み」と早期returnしていたが、スニペット後方の一致は truncate で見切れていた。
  - 修正: スニペット/本文どちらの一致でも**一致位置を中心に窓を切り直す**（前文脈 40→12・後 60→100・行頭引用記号の先頭除去）。既存 `Highlighted` で一致語がハイライトされる。
  - 検証: tsc=0 / eslint=0。実データ(desktop DB read-only)で複数ヒットをシミュレートし、一致語が先頭 pos 9〜13 に出ることを確認（本文一致・スニペット後方一致 両方）。⚠️実機反映は新ビルド(v0.5.56)が要る（現行 v0.5.55 は旧 previewFor=before40）。
  - 補足(別タスク): さらに見やすくするなら検索時だけ `line-clamp-2` で文脈増（レイアウト変更・別立て）。

- [~] **C-dup. 同一メール（同一 Message-ID）が一覧・スレッドに重複表示される（「3通も送った？」の正体）** ※2026-12-04 ユーザー報告・実データ確認済／**read-side dedup 実装（fix/20261204-dedup-message-id・PR）・根治(同期/データprune)は残**
  - 症状: 「御礼」スレッドが ⌄3 で同一内容が3行。ユーザー「本当に3通も送ってる？バグ？」。
  - 実データ（デスクトップ版DB直読み・read-only）: **実体は1通**。3行とも同じ `message_id`（`<E702…@igrek.biz>`・同一本文 body_len=165・受信メール）。ローカルは別IDで3重キャッシュ: `imap/INBOX:3364`＋`imap/INBOX:3365`（同INBOXに別UID）＋`imap/INBOX.Archive:791`（アーカイブ側）。→ **送信事故ではない／朝凪が送ったものでもない**（received）。
  - 規模: 同一 message_id の重複グループ **211**・重複行 **464**・余剰 **253行／全1060行**（≈24%）。IMAP 内訳 INBOX 489＋INBOX.Archive 301＋Sent 182＋pending 82。アーカイブ済みが INBOX と INBOX.Archive の両方に別ID(=mailbox:uid)で残るのが主因＋INBOX内に同一UID違いも散見。
  - 原因（特定）: ローカルキャッシュのキーが `(account, id=mailbox:uid)`。同一サーバーメッセージが複数メールボックス（INBOX / INBOX.Archive）・複数UIDに現れると別行として保存され、一覧・スレッド数が `message_id` で畳まれない。`lib/db.ts`（messages PK=(account,id)）／一覧・スレッド集計（`threadCounts`/`cachedThread` 周辺）。
  - ✅ 第一手＝**読み取り側で message_id 重複排除（非破壊・DB行は消さない）** 実装（PR）:
    - `lib/db.ts` に `dedupeByMessageId(emails)`（キー=`account+message_id`、残す1通の選好 = 状態 inbox>sent>archived>spam>trashed → starred → read → id 安定、入力順保持、message_id 空は常に残す）。
    - 適用: `cachedThread`（IMAP は `provider.thread` 無く常にここ＝スレッド展開の「3通」解消）／一覧 `route.ts finalize`＋starred 経路（ライブ×キャッシュを provider id でマージした後に畳む）。
    - `threadCounts` を **distinct message_id**（＋message_id空の行は各1）で数え、会話バッジの水増しを解消。
    - 併せて `cachedThread` の `LIMIT 50` を **dedup 後に** 効かせるよう修正（生 LIMIT だと重複だらけのスレッドでバッジ=distinct と表示数がズレる実バグを炙り出した→生は LIMIT 500→畳んで 50 件）。
    - 実データ検証（デスクトップDB直読み・read-only）: 最悪スレッド 生83行→**23通**（＝threadCounts distinct 23 と一致）／archived 519→278／imap 全 1064→809。tsc=0 / eslint=0。
  - ⚠️ 残（根治・別PR・方式確認要）: (1) **IMAP 同期側**で Archive を別メッセージ扱いしない／UID 再採番で旧行を残さない。(2) **既存 DB の冗長行 prune**（破壊的＝`prune()` で message_id ごとに preferEmail の負け行を削除。保持上限を食う ~24% の無駄を回収）。read-side は表示を直すが DB は肥大し続けるため。
  - 優先度: 中（不安の元＝「送った？」の誤解を生む）。#499（止まらない）とは別PR。

---

## P1 — AIアシスタント強化（順: D → A → C、ユーザー決定済）

- [x] **C1 (D). パネル内マルチターン会話**（会話スレッド・推奨決定済）— 実装（PR #491）・**v0.5.55 配布済（#493）**
  - 返信コンポーザのAIレールに「添削 ⇄ 相談」トグルを追加。相談は本文を書き換えないマルチターンチャット（新規 `ComposerChat.tsx`）。元メール＋書きかけ下書きを参考に渡し、「“承知しました” は英語で？」等の本文外の相談にも答える。既存 `/api/ai/ask` に `mode:"assist"`（作文アシスタントのsystem）＋ `chat`（直近履歴）を追加して流用。PIIマスクの関所は維持（下書き・履歴もマスクして送信）。
  - 検証: tsc=0 / eslint=0 / 実機（:3100）でトグル・送信・ストリーム・本文非改変・エラー収容を確認。AI実応答もオンプレ Ollama（qwen2.5:14b @ localhost:11435）で end-to-end 確認済：assist単発（クロスリンガル質問に実応答）＋マルチターン（履歴から話題引き継ぎ）。
- [ ] **C2 (A). 添削・会話用に別モデル `assistModel`**
  - 既存 `judgmentModel` と同じ機構（未設定時 `model` フォールバック）。ローカルqwenは下書き用に残し、添削だけ Claude 等に向けられる。「仏語で書いて」等のクロスリンガル指示遵守が本質的に改善。
- [ ] **C3 (B'). 言語指示の遵守**: 「仏語で書いて/訳して」を効かせる。主に C2 で解決＋ `REFINE_SYSTEM` 微修正。※当初の「言語ロック」は誤解（ユーザーは仏語で書いてほしかった）。ロックではなく“指示実行”。
- [ ] **C4 (C). 進捗可視化**: 部分出力の逐次表示＋経過秒＋停滞検知。`/api/ai/suggest` は現状非ストリームなので要改修。「考え中…／提案を作成中」が固まって見える問題の解消。

---

## P2 — 要確認・調査

- [ ] **D1. 本文リンクが開かない（＝「クリックの制御」の正体）** ※2026-12-03 定義確定・ユーザーは後回し可と明言
  - 症状: メール本文（HTML/テキスト）内のリンク（例: 「書類を確認する」等）をクリックしても**何も開かない**。
  - 要望: **外部ブラウザで開く**のが第一希望。内部（アプリ内）ブラウザで開くのでも可。
  - 推定原因（未検証・要調査）: Tauri WebView 内で `<a href>` の既定ナビゲーションが抑止されている／`target=_blank` が no-op。Shopify 版の `window.open` 禁止とは別物（こちらは Tauri デスクトップ）。
  - 実装方針メモ: 本文リンクのクリックを横取りし、Tauri の `shell.open`（OS 既定ブラウザ）へ渡す。capability に `shell:allow-open` ＋ 許可スコープが必要。`HtmlMailView.tsx` / `QuotedText.tsx` / `EmailReader.tsx` のリンク描画箇所でハンドラ付与。外部 URL のみ（mailto 等は別扱い）。
  - 優先度: 後回し可（実装にやや時間がかかるため TODO 化）。

---

## 別件バックログ（既出・別トピック）

- [ ] 音声入力(STT): 既定=初回DLのローカル whisper(small-q5 ~180MB)／上級=オンプレ。インストーラは太らせない。
- [ ] メモリ実測(~2GB がリークか定常か)。
- [ ] DiskSage の期間デルタ表示（**別リポ**）。
- [ ] v0.5.44 の mac メニュー日本語化を実機確認。
- [ ] **MCP の返信機能（現状と不足）**。`mcp/asanagi-mcp.mjs` のツールは9個（search_mail/list_recent/get_thread/check_received/get_email/list_projects/create_draft/list_todos/create_todo）。
  - ✅ **返信（スレッド継承）はできる**: `create_draft` に `reply_to_id` を渡すと差出人・件名(Re:)・`threadId`/`inReplyTo` を引き継いだ**返信下書き**を作る（送信はせず drafts.json に保存 → アプリから手動送信。local-first の歯止め）。
  - ✅ **全員に返信(reply-all)実装済 (#495・MCP v0.1.5)**: `create_draft(reply_all=true, reply_to_id=…)` で差出人→To、元 To/Cc→Cc、自分のアドレス（`.data/email-settings.json` の gmail/imap）を除外して宛先生成。重複は大小無視で排除。**送信はせず下書きまで**（宛先確認を促す note 付き）。
  - ❌ **添付ファイル非対応**: `create_draft` の入力は body/reply_to_id/reply_all/to/cc/subject/account のみ。添付を渡すフィールドも、元メール添付の引き継ぎも、download/add 添付ツールも無い。→ 添付対応は要設計（ファイルパス受け渡し or 元メール添付の参照継承）。
- [ ] **MCP 送信ロック解除オプション（本体側で保有・既定OFF）** ※ユーザー要望 2026-12-03
  - 現状: MCP には「送信」ツールが**あえて無い**（人間が最終送信する local-first の歯止め）。これは維持が基本方針。
  - 将来やりたくなった時の設計: 「送信できる／できない」のスイッチを **MCP の引数ではなく本体（アプリ）側の設定**として持つ（＝キルスイッチは人間が握る）。既定 **OFF＝下書きまで**（＝safety ON で送れない）。明示的に ON にした時だけ、MCP の送信系ツールが有効になる。
  - 実装の勘所（未着手・メモ）: アプリの設定（`.data` 内）に `mcpAllowSend: false` 相当のフラグを置き、MCP 起動時／ツール呼び出し時にそれを読んでゲートする。フラグ OFF なら送信ツールは呼ばれても拒否（下書き退避）。本体 UI に ON/OFF トグル（赤文字・既定OFF・「MCP が実送信できるようになります」警告つき）。
  - 判断保留: そもそも「送信まで MCP に載せるか」は要再確認。載せる場合も上記ゲート必須。

## 進行中 / 完了（直近）

- [x] **#484** PIIガードレール / **#485** TASK.md / **#486** A1引用外出し — マージ済。
- [x] **#487** v0.5.53 版上げ → `app-v0.5.53` タグ → desktop ビルド起動済（配布物は GitHub Releases）。
- [x] **#488** 選択UX B1/B2 — マージ済。
- [x] **#489** A3 drafts.json 肥大の根治（巨大html除外）— マージ済。既存16MBファイルも html strip で 1.2MB に掃除済。
- [x] **#490** v0.5.54 版上げ（#488/#489 同梱）— マージ済 → `app-v0.5.54` タグ → desktop ビルド成功。
- [x] **#491** P1 C1(D) パネル内マルチターン相談 — マージ済（実応答オンプレ Ollama で確認済）。
- [x] **#492** C-tab1 作成タブ往復の受信箱保持 — マージ済。
- [x] **#493** v0.5.55 版上げ（#491/#492 同梱）— マージ済 → `app-v0.5.55` タグ → **desktop ビルド成功・配布物 Releases 公開済**。
- [x] **判定モデル修正**（PRなし・`.data/ai-settings.json`）: `judgmentModel` が在庫なしの `qwen3:4b` だったため `qwen2.5:7b` に変更（11435 在庫確認済み）。メイン下書きモデルは `qwen2.5:14b` のまま。
- [x] **Bcc が下書き再開で消える不具合 — 修正（feat/20261203-draft-bcc-restore）**: 保存時は Bcc も `drafts.json` に入る（実機ラウンドトリップで確認）が、再開経路 `openDraft`（MailApp.tsx）が `bcc` を渡さず `ComposeInit` にも `bcc` フィールドが無く、recipients 初期値が常に `bcc:""` のため再開で Bcc が欠落＋次の autosave で実データまで上書き消去されていた。修正: `ComposeInit.bcc?` 追加／`openDraft` で `bcc: d.bcc ?? []`／recipients 初期化を `formatAddressList(init.bcc ?? [])`。tsc=0・eslint 新規警告0・実機(:3100)で再開時の Bcc 復元を確認。Cc は従来どおり復元され問題なし。
- [x] **MCP 向き先修正（PRなし・`~/.claude.json`）**: asanagi MCP の `env.ASANAGI_DATA_DIR` 未設定だと既定でリポジトリ `.data`（開発用・IMAP同期が11-20停止）を読むため、`check_received` 等が実際のデスクトップ版受信箱と食い違っていた。`ASANAGI_DATA_DIR=~/Library/Application Support/com.foresthill.asanagi` を設定（反映は MCP 再接続後）。

## 次の候補（順不同・ユーザー確認待ち）

- **P1 C2(A)** 添削・会話用 `assistModel`（弱モデルのクロスリンガル指示遵守の本命）
- **P1 C3(B')** 言語指示の遵守（主に C2 で解決）
- **P1 C4(C)** 進捗可視化（`/api/ai/suggest` のストリーム化）
- **B3** 選択→指示フローの磨き込み
- **D1** 「クリックの制御」の定義確認
