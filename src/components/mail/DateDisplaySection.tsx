"use client";

/**
 * 設定: 日付の表示に添える注釈（旧暦・六曜・月齢）の個別トグル。表示専用で、送信メールには
 * 影響しない。端末ごとの好みなので localStorage（@/lib/datefmt-prefs）。
 */

import { useI18n } from "@/lib/i18n";
import {
  ANNOTATOR_ORDER,
  type AnnotatorId,
  setAnnotatorEnabled,
  useDateAnnotators,
} from "@/lib/datefmt-prefs";

const LABEL_KEY: Record<AnnotatorId, string> = {
  lunar: "dateDisplay.lunar",
  rokuyo: "dateDisplay.rokuyo",
  moonage: "dateDisplay.moonage",
};

export function DateDisplaySection() {
  const { t } = useI18n();
  const enabled = useDateAnnotators();
  return (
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
  );
}
