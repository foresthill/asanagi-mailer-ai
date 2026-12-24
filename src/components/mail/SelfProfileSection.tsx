"use client";

import { useEffect, useState } from "react";
import { UserRound } from "lucide-react";
import { useI18n } from "@/lib/i18n";

/**
 * 書き手プロフィール「私について」: the user's role, duties and relationships,
 * injected into every AI reply / compose / refine and project extraction so the
 * AI knows whose standpoint it writes from. User-authored only.
 */
export function SelfProfileSection() {
  const { t } = useI18n();
  const [profile, setProfile] = useState<string>("");
  const [loaded, setLoaded] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let alive = true;
    fetch("/api/ai/self-profile")
      .then((r) => {
        if (!r.ok) throw new Error(String(r.status));
        return r.json();
      })
      .then((d) => {
        if (!alive) return;
        setProfile(d.profile ?? "");
        setLoaded(true);
      })
      .catch(() => {
        // Stay disabled: an editable blank box would overwrite the saved
        // profile with "" on the next blur.
      });
    return () => {
      alive = false;
    };
  }, []);

  async function save(text: string) {
    try {
      const res = await fetch("/api/ai/self-profile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!res.ok) return;
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch {
      /* best-effort — retries on next blur */
    }
  }

  return (
    <section className="border-t border-border pt-4">
      <h3 className="flex items-center gap-1.5 text-sm font-medium">
        <UserRound className="size-4 text-accent" />
        {t("self.title")}
        {saved && (
          <span className="text-xs font-normal text-accent">
            {t("self.saved")}
          </span>
        )}
      </h3>
      <p className="mt-1 text-xs text-fg-muted">
        {t("self.intro")}
        <br />
        {t("self.example")}
      </p>
      <textarea
        value={loaded ? profile : ""}
        onChange={(e) => setProfile(e.target.value)}
        onBlur={(e) => save(e.target.value)}
        disabled={!loaded}
        placeholder={t("self.placeholder")}
        rows={4}
        maxLength={2000}
        aria-label={t("self.title")}
        className="mt-3 w-full resize-y rounded-lg border border-border bg-bg px-3 py-2 text-sm outline-none focus:border-accent disabled:opacity-60"
      />
    </section>
  );
}
