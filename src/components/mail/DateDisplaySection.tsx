"use client";

/**
 * 設定: 日時の表示。一覧の日時を相対（◯時間前）/ 絶対（12/9 18:00）で切替え、さらに
 * 日付に添える注釈（旧暦・六曜・月齢）を個別トグルする。どちらも表示専用で送信メールには
 * 影響しない。端末ごとの好みなので localStorage（@/lib/datefmt-prefs）。
 */

import { useI18n } from "@/lib/i18n";
import {
  ANNOTATOR_ORDER,
  type AnnotatorId,
  type DateFormatMode,
  setAnnotatorEnabled,
  setDateFormatMode,
  useDateAnnotators,
  useDateFormatMode,
} from "@/lib/datefmt-prefs";

const LABEL_KEY: Record<AnnotatorId, string> = {
  lunar: "dateDisplay.lunar",
  rokuyo: "dateDisplay.rokuyo",
  moonage: "dateDisplay.moonage",
};

const MODES: DateFormatMode[] = ["relative", "absolute"];
const MODE_LABEL: Record<DateFormatMode, string> = {
  relative: "dateFormat.relative",
  absolute: "dateFormat.absolute",
};

export function DateDisplaySection() {
  const { t } = useI18n();
  const enabled = useDateAnnotators();
  const mode = useDateFormatMode();
  return (
    <div className="flex flex-col gap-2.5">
      {/* 一覧の日時表示: 相対 / 絶対 */}
      <div className="flex flex-col gap-2 rounded-xl border border-border bg-bg px-3 py-2.5">
        <span className="flex flex-col gap-0.5 text-xs">
          <span className="font-medium">{t("dateFormat.title")}</span>
          <span className="text-[11px] leading-relaxed text-fg-subtle">
            {t("dateFormat.desc")}
          </span>
        </span>
        <div className="flex gap-1.5 pl-1">
          {MODES.map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => setDateFormatMode(m)}
              className={
                mode === m
                  ? "rounded-lg border border-[var(--accent,#6d5ae6)] bg-[color-mix(in_srgb,var(--accent,#6d5ae6)_14%,transparent)] px-2.5 py-1 text-xs font-medium"
                  : "rounded-lg border border-border px-2.5 py-1 text-xs text-fg-subtle"
              }
            >
              {t(MODE_LABEL[m])}
            </button>
          ))}
        </div>
      </div>
      {/* 日付に添える注釈: 旧暦・六曜・月齢 */}
      <div className="flex flex-col gap-2 rounded-xl border border-border bg-bg px-3 py-2.5">
        <span className="flex flex-col gap-0.5 text-xs">
          <span className="font-medium">{t("dateDisplay.title")}</span>
          <span className="text-[11px] leading-relaxed text-fg-subtle">
            {t("dateDisplay.desc")}
          </span>
        </span>
        <div className="flex flex-col gap-1.5 pl-1">
          {ANNOTATOR_ORDER.map((id) => (
            <label key={id} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={enabled.has(id)}
                onChange={(e) => setAnnotatorEnabled(id, e.target.checked)}
                className="size-4 accent-[var(--accent,#6d5ae6)]"
              />
              <span className="text-xs">{t(LABEL_KEY[id])}</span>
            </label>
          ))}
        </div>
        <span className="text-[11px] leading-relaxed text-fg-subtle">
          {t("dateDisplay.note")}
        </span>
      </div>
    </div>
  );
}
