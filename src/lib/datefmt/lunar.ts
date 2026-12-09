/**
 * 旧暦 (Japanese lunisolar, 天保暦-style 定気法) runtime: a plain lookup over a static
 * month-start table. No astronomy, no network, no deps — local-first clean.
 *
 * The table (lunar-table.json) is generated and VERIFIED against 国立天文台 暦要項 by
 * scripts/gen-lunar-table.mjs. Dates outside the table's range return null (the caller
 * then shows no 旧暦 annotation), so coverage is honest: we never guess past the data.
 *
 * 六曜 and 月齢 ride on the same table — both derive from the 旧暦 month/day.
 */

import tableJson from "./lunar-table.json";

type MonthStart = { d: string; m: number; leap?: boolean };
const TABLE = tableJson as {
  range: { from: number; to: number };
  months: MonthStart[];
};

// Gregorian (y,m,d) -> Julian Day Number (same convention as the generator).
function gregToDayNum(y: number, m: number, d: number): number {
  const a = Math.floor((14 - m) / 12);
  const yy = y + 4800 - a;
  const mm = m + 12 * a - 3;
  return (
    d +
    Math.floor((153 * mm + 2) / 5) +
    365 * yy +
    Math.floor(yy / 4) -
    Math.floor(yy / 100) +
    Math.floor(yy / 400) -
    32045
  );
}

// Precompute month-start day numbers once (ascending; the table is already sorted).
const STARTS: { dn: number; m: number; leap: boolean }[] = TABLE.months.map((e) => {
  const [y, mo, da] = e.d.split("-").map(Number);
  return { dn: gregToDayNum(y, mo, da), m: e.m, leap: !!e.leap };
});
const FIRST_DN = STARTS.length ? STARTS[0].dn : 0;
const LAST_DN = STARTS.length ? STARTS[STARTS.length - 1].dn : 0;

export interface LunarDate {
  month: number; // 旧暦月 1..12
  day: number; // 旧暦日 1..30
  leap: boolean; // 閏月か
}

/**
 * Convert a Gregorian calendar day to 旧暦. Uses the date's LOCAL calendar day (which is
 * what the UI shows); for users in JST this equals the 旧暦's native JST day. Returns null
 * when the date falls outside the generated table range (then no annotation is shown).
 */
export function toLunar(y: number, m: number, d: number): LunarDate | null {
  if (!STARTS.length) return null;
  const dn = gregToDayNum(y, m, d);
  // Only answer within [first month-start, last month-start + ~1 month).
  if (dn < FIRST_DN || dn > LAST_DN + 30) return null;
  // Binary search: latest month-start <= dn.
  let lo = 0;
  let hi = STARTS.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (STARTS[mid].dn <= dn) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (idx < 0) return null;
  const start = STARTS[idx];
  return { month: start.m, day: dn - start.dn + 1, leap: start.leap };
}

// 六曜: determined by (旧暦月 + 旧暦日) mod 6. Leap flag does not affect it.
const ROKUYO = ["大安", "赤口", "先勝", "友引", "先負", "仏滅"] as const;
export function rokuyo(l: LunarDate): string {
  return ROKUYO[(l.month + l.day) % 6];
}

/**
 * 月齢 (moon age), day granularity. 旧暦1日 is the day of the 朔 (new moon), so the age in
 * whole days is (旧暦日 - 1). This is a calendar-grade approximation (no sub-day fraction),
 * which matches how 旧暦 is shown here.
 */
export function moonAge(l: LunarDate): number {
  return l.day - 1;
}

export const LUNAR_RANGE = TABLE.range;
