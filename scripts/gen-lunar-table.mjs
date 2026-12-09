// Build-time generator for the Japanese lunisolar (旧暦 / 天保暦-style, 定気法) month-start table.
//
// WHY a generator + static table (not runtime computation):
//   The conversion needs astronomical values (new-moon instants 朔 and major solar
//   terms 中気). Computing them at runtime would ship fragile astronomy code into the
//   app and risk subtle 閏月 bugs. Instead we compute once here (pure Meeus math, no
//   deps, no network), VERIFY the output against 国立天文台 (NAO) published data, and
//   ship only the resulting static table. The runtime (src/lib/datefmt/lunar.ts) is a
//   plain table lookup — small, auditable, offline, and local-first clean.
//
// Run:  node scripts/gen-lunar-table.mjs
//       → writes src/lib/datefmt/lunar-table.json (throws if verification fails).
//
// Verified against NAO 令和8年(2026)暦要項 朔弦望 and documented 閏月 placements:
//   https://eco.mtk.nao.ac.jp/koyomi/yoko/2026/rekiyou263.html
//
// Range: month-starts whose Gregorian start year is EMIT_FROM..EMIT_TO. Dates outside
// this range get no 旧暦 annotation at runtime (graceful null). Email dates are recent,
// so this comfortably covers real use; extend the range and re-run to widen it.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const EMIT_FROM = 2015;
const EMIT_TO = 2040;

const RAD = Math.PI / 180;
const sin = (d) => Math.sin(d * RAD);

// ΔT (TT - UT) seconds, Espenak-Meeus polynomial for 2005-2050.
function deltaT(year) {
  const t = year - 2000;
  return 62.92 + 0.32217 * t + 0.005589 * t * t;
}

// New moon (Meeus "Astronomical Algorithms" ch.49), returns JDE in Dynamical Time (TT).
function newMoonJDE(k) {
  const T = k / 1236.85;
  const T2 = T * T, T3 = T2 * T, T4 = T3 * T;
  const jde = 2451550.09766 + 29.530588861 * k + 0.00015437 * T2
    - 0.000000150 * T3 + 0.00000000073 * T4;
  const E = 1 - 0.002516 * T - 0.0000074 * T2;
  const M = 2.5534 + 29.1053567 * k - 0.0000014 * T2 - 0.00000011 * T3;
  const Mp = 201.5643 + 385.81693528 * k + 0.0107582 * T2 + 0.00001238 * T3 - 0.000000058 * T4;
  const F = 160.7108 + 390.67050284 * k - 0.0016118 * T2 - 0.00000227 * T3 + 0.000000011 * T4;
  const Om = 124.7746 - 1.56375588 * k + 0.0020672 * T2 + 0.00000215 * T3;
  let c = 0;
  c += -0.40720 * sin(Mp);
  c += 0.17241 * E * sin(M);
  c += 0.01608 * sin(2 * Mp);
  c += 0.01039 * sin(2 * F);
  c += 0.00739 * E * sin(Mp - M);
  c += -0.00514 * E * sin(Mp + M);
  c += 0.00208 * E * E * sin(2 * M);
  c += -0.00111 * sin(Mp - 2 * F);
  c += -0.00057 * sin(Mp + 2 * F);
  c += 0.00056 * E * sin(2 * Mp + M);
  c += -0.00042 * sin(3 * Mp);
  c += 0.00042 * E * sin(M + 2 * F);
  c += 0.00038 * E * sin(M - 2 * F);
  c += -0.00024 * E * sin(2 * Mp - M);
  c += -0.00017 * sin(Om);
  c += -0.00007 * sin(Mp + 2 * M);
  c += 0.00004 * sin(2 * Mp - 2 * F);
  c += 0.00004 * sin(3 * M);
  c += 0.00003 * sin(Mp + M - 2 * F);
  c += 0.00003 * sin(2 * Mp + 2 * F);
  c += -0.00003 * sin(Mp + M + 2 * F);
  c += 0.00003 * sin(Mp - M + 2 * F);
  c += -0.00002 * sin(Mp - M - 2 * F);
  c += -0.00002 * sin(3 * Mp + M);
  c += 0.00002 * sin(4 * Mp);
  const A = [
    299.77 + 0.107408 * k - 0.009173 * T2,
    251.88 + 0.016321 * k,
    251.83 + 26.651886 * k,
    349.42 + 36.412478 * k,
    84.66 + 18.206239 * k,
    141.74 + 53.303771 * k,
    207.14 + 2.453732 * k,
    154.84 + 7.30686 * k,
    34.52 + 27.261239 * k,
    207.19 + 0.121824 * k,
    291.34 + 1.844379 * k,
    161.72 + 24.198154 * k,
    239.56 + 25.513099 * k,
    331.55 + 3.592518 * k,
  ];
  const Ac = [0.000325, 0.000165, 0.000164, 0.000126, 0.00011, 0.000062,
    0.00006, 0.000056, 0.000047, 0.000042, 0.00004, 0.000037, 0.000035, 0.000023];
  for (let i = 0; i < A.length; i++) c += Ac[i] * sin(A[i]);
  return jde + c;
}

// Sun apparent longitude (deg 0..360) at JDE (TT). Meeus ch.25 (low accuracy, ample here).
function sunLongitude(jde) {
  const T = (jde - 2451545) / 36525;
  const L0 = 280.46646 + 36000.76983 * T + 0.0003032 * T * T;
  const M = 357.52911 + 35999.05029 * T - 0.0001537 * T * T;
  const C = (1.914602 - 0.004817 * T - 0.000014 * T * T) * sin(M)
    + (0.019993 - 0.000101 * T) * sin(2 * M)
    + 0.000289 * sin(3 * M);
  const Om = 125.04 - 1934.136 * T;
  const app = L0 + C - 0.00569 - 0.00478 * sin(Om);
  return ((app % 360) + 360) % 360;
}

// JDE(TT) -> JST civil day number (integer JDN of the civil day in JST = UT+9h).
function jdeToJstDayNum(jde) {
  const approxYear = 2000 + (jde - 2451545) / 365.25;
  const jdUt = jde - deltaT(approxYear) / 86400;
  const jdJst = jdUt + 9 / 24;
  return Math.floor(jdJst + 0.5);
}

function dayNumToGreg(J) {
  const a = J + 32044;
  const b = Math.floor((4 * a + 3) / 146097);
  const c = a - Math.floor((146097 * b) / 4);
  const d = Math.floor((4 * c + 3) / 1461);
  const e = c - Math.floor((1461 * d) / 4);
  const m = Math.floor((5 * e + 2) / 153);
  const day = e - Math.floor((153 * m + 2) / 5) + 1;
  const month = m + 3 - 12 * Math.floor(m / 10);
  const year = 100 * b + d - 4800 + Math.floor(m / 10);
  return { y: year, m: month, d: day };
}

function gregToDayNum(y, m, d) {
  const a = Math.floor((14 - m) / 12);
  const yy = y + 4800 - a;
  const mm = m + 12 * a - 3;
  return d + Math.floor((153 * mm + 2) / 5) + 365 * yy
    + Math.floor(yy / 4) - Math.floor(yy / 100) + Math.floor(yy / 400) - 32045;
}

// Sun longitude at JST midnight of a civil day number.
function sunLongAtJstDayStart(dayNum) {
  const approxYear = 2000 + (dayNum - 2451545) / 365.25;
  const jdJst = dayNum - 0.5;
  const jdUt = jdJst - 9 / 24;
  const jde = jdUt + deltaT(approxYear) / 86400;
  return sunLongitude(jde);
}

function crosses(l0, l1, target) {
  let a = l0, b = l1;
  if (b < a) b += 360;
  let t = target;
  if (t < a) t += 360;
  return a <= t && t < b;
}

// Winter solstice (sun longitude 270) JST day number for a Gregorian year.
function winterSolsticeDayNum(year) {
  for (let d = 18; d <= 26; d++) {
    const dn = gregToDayNum(year, 12, d);
    if (crosses(sunLongAtJstDayStart(dn), sunLongAtJstDayStart(dn + 1), 270)) return dn;
  }
  return gregToDayNum(year, 12, 22);
}

// Does the month [sakuDay, nextSakuDay) contain a 中気 (a multiple-of-30° solar longitude)?
function hasMajorTerm(sakuDay, nextSakuDay) {
  const s0 = Math.floor(sunLongAtJstDayStart(sakuDay) / 30);
  const sN = Math.floor(sunLongAtJstDayStart(nextSakuDay) / 30);
  return ((sN - s0 + 12) % 12) === 1;
}

// Build new-moon day-number list over a k range (wide enough to bracket 冬至 spans).
function buildSaku(kStart, kEnd) {
  const arr = [];
  for (let k = kStart; k <= kEnd; k++) arr.push(jdeToJstDayNum(newMoonJDE(k)));
  return arr;
}

// Assign 旧暦 month number + leap flag to each 朔, via the 冬至→冬至 rule.
// 旧11月 = the month containing 冬至. A span with 13 months has a leap month:
// the first month after 11月 that contains no 中気, repeating the previous number.
function assignMonths(saku, yearFrom, yearTo) {
  const result = new Map();
  const ws = new Map();
  for (let y = yearFrom; y <= yearTo + 1; y++) {
    const wsDay = winterSolsticeDayNum(y);
    let idx = -1;
    for (let i = 0; i < saku.length - 1; i++) {
      if (saku[i] <= wsDay && wsDay < saku[i + 1]) { idx = i; break; }
    }
    ws.set(y, idx);
  }
  for (let y = yearFrom; y <= yearTo; y++) {
    const i0 = ws.get(y);
    const i1 = ws.get(y + 1);
    if (i0 == null || i1 == null || i0 < 0 || i1 < 0) continue;
    const leapYear = i1 - i0 === 13;
    let leapAssigned = false;
    let monthNum = 11;
    for (let i = i0; i < i1; i++) {
      let leap = false;
      if (leapYear && !leapAssigned && i > i0 && !hasMajorTerm(saku[i], saku[i + 1])) {
        leap = true;
        leapAssigned = true;
      }
      if (leap) {
        // leap month repeats the number of the (previous) month
        result.set(saku[i], { m: ((monthNum - 2 + 12) % 12) + 1, leap: true });
      } else {
        result.set(saku[i], { m: ((monthNum - 1) % 12) + 1, leap: false });
        monthNum++;
      }
    }
  }
  return result;
}

// ---- generate ----
const saku = buildSaku(160, 530); // ~2013..2043, brackets 冬至 spans 2013..2042
const months = assignMonths(saku, 2013, 2041);

const all = [];
for (const dn of saku) {
  const info = months.get(dn);
  if (!info) continue;
  const g = dayNumToGreg(dn);
  all.push({ dn, y: g.y, greg: `${g.y}-${String(g.m).padStart(2, "0")}-${String(g.d).padStart(2, "0")}`, m: info.m, leap: info.leap });
}
all.sort((a, b) => a.dn - b.dn);

// ---- VERIFY against authoritative data (throws on mismatch) ----
function assert(cond, msg) { if (!cond) throw new Error(`[gen-lunar-table] verification FAILED: ${msg}`); }

const saku2026 = all.filter((e) => e.y === 2026).map((e) => e.greg);
const expect2026 = ["2026-01-19", "2026-02-17", "2026-03-19", "2026-04-17", "2026-05-17",
  "2026-06-15", "2026-07-14", "2026-08-13", "2026-09-11", "2026-10-11", "2026-11-09", "2026-12-09"];
assert(JSON.stringify(saku2026) === JSON.stringify(expect2026), `2026 朔 ${saku2026.join(",")}`);

const leapByYear = {};
for (const e of all) if (e.leap) leapByYear[e.y] = `閏${e.m}(${e.greg})`;
assert(leapByYear[2020]?.startsWith("閏4"), `2020 leap = ${leapByYear[2020]}`);
assert(leapByYear[2023]?.startsWith("閏2"), `2023 leap = ${leapByYear[2023]}`);
assert(leapByYear[2025]?.startsWith("閏6"), `2025 leap = ${leapByYear[2025]}`);
assert(!leapByYear[2026] && !leapByYear[2027], `2026/2027 should have no leap`);
assert(leapByYear[2028]?.startsWith("閏5"), `2028 leap = ${leapByYear[2028]}`);

// 旧正月 spot checks (all must be 旧1/1)
function toLunar(y, m, d) {
  const dn = gregToDayNum(y, m, d);
  let best = null;
  for (const e of all) { if (e.dn <= dn) best = e; else break; }
  return best ? { m: best.m, day: dn - best.dn + 1, leap: best.leap } : null;
}
for (const [y, m, d] of [[2024, 2, 10], [2025, 1, 29], [2023, 1, 22], [2026, 2, 17]]) {
  const l = toLunar(y, m, d);
  assert(l && l.m === 1 && l.day === 1 && !l.leap, `旧正月 ${y}-${m}-${d} => ${JSON.stringify(l)}`);
}

// ---- emit (bounded to EMIT range) ----
const emitted = all
  .filter((e) => e.y >= EMIT_FROM && e.y <= EMIT_TO)
  .map((e) => ({ d: e.greg, m: e.m, ...(e.leap ? { leap: true } : {}) }));

const out = {
  _note: "Generated by scripts/gen-lunar-table.mjs — do not edit by hand. Verified against 国立天文台 暦要項.",
  source: "https://eco.mtk.nao.ac.jp/koyomi/yoko/2026/rekiyou263.html",
  range: { from: EMIT_FROM, to: EMIT_TO },
  months: emitted,
};

const here = dirname(fileURLToPath(import.meta.url));
const dest = join(here, "..", "src", "lib", "datefmt", "lunar-table.json");
writeFileSync(dest, JSON.stringify(out, null, 0) + "\n", "utf8");
console.log(`✓ verification passed. Wrote ${emitted.length} month-starts (${EMIT_FROM}-${EMIT_TO}) to ${dest}`);
