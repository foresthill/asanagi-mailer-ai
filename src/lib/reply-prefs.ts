/**
 * 「送信してアーカイブ」のプリファレンス。
 *
 * 返信を送ったとき、返信元メールを受信トレイから自動でアーカイブ（＝片付け）するか。
 * これは純粋に「受信トレイの運用スタイル」の好みで端末ごとに閉じていてよいので
 * localStorage に置く（local-first・同期読み取りで送信フローをブロックしない）。
 *
 * 既定は OFF。理由: 返信は「この相手は重要」の証であり、返信するたびに相手のメールが
 * 受信トレイから消えると、よくやり取りする最重要の相手ほど見えなくなる（ユーザー指摘
 * 2026-12-15）。インボックスゼロ運用を好む人だけ ON にする。
 *
 * なお、ON/OFF いずれでも「返信した相手＝重要度が高い」は学習する（アーカイブ学習は
 * しない）。その学習は送信フロー側（MailApp.onSent → /api/emails/[id] repliedImportant）
 * で行い、この設定とは独立。
 */

const KEY = "asanagi:archive-on-reply";

/** 既定は OFF（返信してもアーカイブしない）。 */
export const DEFAULT_ARCHIVE_ON_REPLY = false;

export function getArchiveOnReply(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    // localStorage 不可（プライベートウィンドウ等）→ 既定（OFF）へ。
    return DEFAULT_ARCHIVE_ON_REPLY;
  }
}

export function setArchiveOnReply(on: boolean): void {
  try {
    localStorage.setItem(KEY, on ? "1" : "0");
  } catch {
    // 保存できなくても致命的ではない（次回また既定）。
  }
}
