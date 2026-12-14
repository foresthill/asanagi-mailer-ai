"use client";

import { useEffect, useState } from "react";

/**
 * 入力のもたつきを実機（特に配布アプリ=WKWebView）で数値化するための診断HUD。
 *
 * 普段は何もしない（描画も計測もしない）。`Ctrl+Alt+P` でトグル、設定は
 * localStorage(`asanagi:perfhud`)に保持する。配布アプリにはURL欄が無いので
 * クエリではなくキーで出す。dev(Chrome)でも同じ手順で出せるので dev↔実機の
 * 数値を直接比べられる。
 *
 * 測るもの（すべてブラウザ標準APIのみ・ライブラリ非依存）:
 *  - in→frame: 直近の input イベントから次フレーム(rAF)までの ms（＝打鍵が
 *    画面に出るまでの体感レイテンシ）。lastと直近2秒のmax。
 *  - worst frame: 常時 rAF ループで測るフレーム間隔の直近2秒の最大 ms。
 *    16.7ms が理想、大きいほどカクつき。JS が詰まってもCSS合成が重くても出る。
 *  - longtask: PerformanceObserver('longtask') 対応環境のみ。50ms超のタスクの
 *    件数とmax。未対応(古いWebKit等)は n/a 表示（worst frame で代替できる）。
 *
 * 計測結果の読み方（切り分け）:
 *  - in→frame も worst frame も大きい＋longtask大 → JS（再描画/再計算）が重い。
 *  - worst frame 大だが longtask 小/無 → レンダ/合成（CSS・レイヤ）が重い。
 */

interface Stats {
  inFrameLast: number;
  inFrameMax: number;
  worstFrame: number;
  longMax: number;
  longCount: number;
  longSupported: boolean;
}

const WINDOW_MS = 2000;

export function PerfHud() {
  const [enabled, setEnabled] = useState(false);
  const [stats, setStats] = useState<Stats>({
    inFrameLast: 0,
    inFrameMax: 0,
    worstFrame: 0,
    longMax: 0,
    longCount: 0,
    longSupported: false,
  });

  // トグル（Ctrl+Alt+P）。常時1つだけの軽量リスナ。初期値は localStorage から
  // 復元するが、SSR/初回描画は常に null（enabled=false）でhydration不一致を避け、
  // 復元はマウント後(rAF)に遅延して反映する（効果内の同期setStateを避ける）。
  useEffect(() => {
    let restore = 0;
    try {
      if (localStorage.getItem("asanagi:perfhud") === "1") {
        restore = requestAnimationFrame(() => setEnabled(true));
      }
    } catch {
      /* ignore */
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.altKey && (e.key === "p" || e.key === "P")) {
        e.preventDefault();
        setEnabled((v) => {
          const next = !v;
          try {
            localStorage.setItem("asanagi:perfhud", next ? "1" : "0");
          } catch {
            /* ignore */
          }
          return next;
        });
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      if (restore) cancelAnimationFrame(restore);
      window.removeEventListener("keydown", onKey, true);
    };
  }, []);

  // 計測は enabled のときだけ動かす（OFF時はコストゼロ）。
  useEffect(() => {
    if (!enabled) return;

    // 直近2秒のサンプルを保持して max を出す（[時刻, 値]）。
    const inFrame: Array<[number, number]> = [];
    const frames: Array<[number, number]> = [];
    const longs: Array<[number, number]> = [];

    const trim = (arr: Array<[number, number]>, now: number) => {
      while (arr.length && now - arr[0][0] > WINDOW_MS) arr.shift();
    };
    const maxOf = (arr: Array<[number, number]>) =>
      arr.reduce((m, [, v]) => (v > m ? v : m), 0);

    // input → 次フレーム の遅延。
    let pendingInput = 0;
    const onInput = () => {
      if (pendingInput) return;
      pendingInput = performance.now();
      requestAnimationFrame(() => {
        const dt = performance.now() - pendingInput;
        inFrame.push([performance.now(), dt]);
        pendingInput = 0;
      });
    };
    window.addEventListener("input", onInput, true);

    // 常時 rAF ループ：フレーム間隔を測る（カクつきの直接指標）。
    let rafId = 0;
    let prev = performance.now();
    const loop = () => {
      const now = performance.now();
      const delta = now - prev;
      prev = now;
      if (delta > 0) frames.push([now, delta]);
      rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);

    // longtask（対応環境のみ）。
    let longSupported = false;
    let observer: PerformanceObserver | null = null;
    try {
      observer = new PerformanceObserver((list) => {
        const now = performance.now();
        for (const entry of list.getEntries()) {
          longs.push([now, entry.duration]);
        }
      });
      observer.observe({ entryTypes: ["longtask"] });
      longSupported = true;
    } catch {
      longSupported = false;
    }

    // 表示は250msごとに更新（計測自体は毎フレーム）。
    const render = window.setInterval(() => {
      const now = performance.now();
      trim(inFrame, now);
      trim(frames, now);
      trim(longs, now);
      setStats({
        inFrameLast: inFrame.length ? inFrame[inFrame.length - 1][1] : 0,
        inFrameMax: maxOf(inFrame),
        worstFrame: maxOf(frames),
        longMax: maxOf(longs),
        longCount: longs.length,
        longSupported,
      });
    }, 250);

    return () => {
      window.removeEventListener("input", onInput, true);
      cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.clearInterval(render);
    };
  }, [enabled]);

  if (!enabled) return null;

  const isDesktop =
    typeof document !== "undefined" &&
    document.documentElement.dataset.app === "desktop";

  const fmt = (n: number) => (n >= 100 ? Math.round(n) : n.toFixed(1));
  const warn = (n: number, limit: number) =>
    n > limit ? { color: "#ff6b6b" } : undefined;

  return (
    <div
      // 操作の邪魔をしない。入力レイテンシに影響しないよう固定・透過。
      style={{
        position: "fixed",
        right: 8,
        bottom: 8,
        zIndex: 2147483647,
        pointerEvents: "none",
        font: "11px/1.4 ui-monospace, Menlo, monospace",
        background: "rgba(0,0,0,0.78)",
        color: "#e6e6e6",
        padding: "6px 8px",
        borderRadius: 6,
        minWidth: 168,
        whiteSpace: "pre",
      }}
    >
      <div style={{ opacity: 0.7, marginBottom: 2 }}>
        perf {isDesktop ? "· desktop(WKWebView)" : "· web"}
      </div>
      <div>
        in→frame: <span style={warn(stats.inFrameLast, 50)}>{fmt(stats.inFrameLast)}</span>
        {"  max "}
        <span style={warn(stats.inFrameMax, 50)}>{fmt(stats.inFrameMax)}</span>ms
      </div>
      <div>
        worst frame: <span style={warn(stats.worstFrame, 50)}>{fmt(stats.worstFrame)}</span>ms
      </div>
      <div>
        longtask:{" "}
        {stats.longSupported ? (
          <>
            <span style={warn(stats.longMax, 0.0001)}>{fmt(stats.longMax)}</span>ms ×
            {stats.longCount}
          </>
        ) : (
          "n/a"
        )}
      </div>
      <div style={{ opacity: 0.55, marginTop: 2 }}>Ctrl+Alt+P で閉じる</div>
    </div>
  );
}
