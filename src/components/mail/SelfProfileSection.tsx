"use client";

import { useEffect, useState } from "react";
import { UserRound } from "lucide-react";
import { useI18n } from "@/lib/i18n";

type Row = { key: string; label: string; address?: string; profile: string };

/**
 * 書き手プロフィール「私について」: the user's role, duties and relationships,
 * one per sending address (a role belongs to a company, not to the person).
 * Injected into every AI reply / compose / refine and project extraction so the
 * AI knows whose standpoint it writes from. User-authored only.
 */
export function SelfProfileSection() {
  const { t } = useI18n();
  // Empty until loaded: an editable blank box would overwrite the saved
  // profile with "" on the next blur.
  const [rows, setRows] = useState<Row[]>([]);
  const [status, setStatus] = useState<{ key: string; ok: boolean } | null>(null);

  useEffect(() => {
    let alive = true;
    fetch("/api/ai/self-profile")
      .then((r) => {
        if (!r.ok) throw new Error(String(r.status));
        return r.json();
      })
      .then((d) => {
        if (alive) setRows(d.accounts ?? []);
      })
      .catch(() => {
        /* no boxes = nothing to overwrite */
      });
    return () => {
      alive = false;
    };
  }, []);

  async function save(row: Row, text: string) {
    if (text === row.profile) return;
    try {
      const res = await fetch("/api/ai/self-profile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ account: row.key, text }),
      });
      if (!res.ok) throw new Error(String(res.status));
      setRows((rs) => rs.map((r) => (r.key === row.key ? { ...r, profile: text } : r)));
      setStatus({ key: row.key, ok: true });
      setTimeout(() => setStatus((s) => (s?.key === row.key && s.ok ? null : s)), 1500);
    } catch {
      setStatus({ key: row.key, ok: false }); // stays until the next successful save
    }
  }

  return (
    <section className="border-t border-border pt-4">
      <h3 className="flex items-center gap-1.5 text-sm font-medium">
        <UserRound className="size-4 text-accent" />
        {t("self.title")}
      </h3>
      <p className="mt-1 text-xs text-fg-muted">
        {t("self.intro")}
        <br />
        {t("self.example")}
      </p>
      <div className="mt-3 flex flex-col gap-3">
        {rows.map((row) => (
          <label key={row.key} className="flex flex-col gap-1">
            <span className="text-xs text-fg-muted">
              {row.address && row.address !== row.label
                ? `${row.label}（${row.address}）`
                : row.label}
              {status?.key === row.key && (
                <span className={status.ok ? "ml-1 text-accent" : "ml-1 text-high"}>
                  {t(status.ok ? "self.saved" : "self.failed")}
                </span>
              )}
            </span>
            <textarea
              defaultValue={row.profile}
              onBlur={(e) => save(row, e.target.value)}
              placeholder={t("self.placeholder")}
              rows={4}
              maxLength={2000}
              className="w-full resize-y rounded-lg border border-border bg-bg px-3 py-2 text-sm outline-none focus:border-accent"
            />
          </label>
        ))}
      </div>
    </section>
  );
}
