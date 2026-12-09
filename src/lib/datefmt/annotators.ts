/**
 * The bundled date annotators: 旧暦 / 六曜 / 月齢. All three ride on the same 旧暦 engine
 * (lunar.ts), so 六曜 and 月齢 cost almost nothing on top of 旧暦. Importing this module
 * once (at app start) registers them; see annotator.ts for the registry/extension point.
 */

import { registerAnnotator } from "./annotator";
import { moonAge, rokuyo } from "./lunar";

let registered = false;

/** Idempotently register the built-in annotators. Call once on the client at startup. */
export function registerBuiltinAnnotators(): void {
  if (registered) return;
  registered = true;

  // 旧暦: e.g. 「旧11/1」, 閏月は「旧閏6/1」。範囲外(テーブル外)は null。
  registerAnnotator({
    id: "lunar",
    annotate: ({ lunar }) =>
      lunar ? `旧${lunar.leap ? "閏" : ""}${lunar.month}/${lunar.day}` : null,
  });

  // 六曜: 大安・友引など。旧暦が出せる日のみ。
  registerAnnotator({
    id: "rokuyo",
    annotate: ({ lunar }) => (lunar ? rokuyo(lunar) : null),
  });

  // 月齢: 日単位の近似（旧暦日-1）。旧暦が出せる日のみ。
  registerAnnotator({
    id: "moonage",
    annotate: ({ lunar }) => (lunar ? `月齢${moonAge(lunar)}` : null),
  });
}
