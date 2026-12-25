#!/usr/bin/env node
// Gate for .github/workflows/desktop.yml: decides whether a draft desktop
// release is complete enough to publish. The auto-updater reads
// `releases/latest/download/latest.json`, so publishing before every OS has
// uploaded its files makes the updater fail on the missing OS.
//
// Usage: node scripts/check-release-complete.mjs <release-id>
// Needs the `gh` CLI, GH_TOKEN and GITHUB_REPOSITORY (all present in Actions).
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const REQUIRED_PLATFORMS = ["darwin-aarch64", "linux-x86_64", "windows-x86_64"];
const TAG_PATTERN = /^app-v(\d+)\.(\d+)\.(\d+)$/;

/** Returns a list of human-readable problems; empty means safe to publish. */
export function findProblems({ tag, assets, latest }) {
  if (!latest) return ["latest.json がリリースにありません"];
  const problems = [];
  const uploaded = new Set(assets.filter((a) => a.state === "uploaded").map((a) => a.name));
  for (const platform of REQUIRED_PLATFORMS) {
    const entry = latest.platforms?.[platform];
    if (!entry) {
      problems.push(`latest.json に ${platform} がありません`);
      continue;
    }
    if (!entry.signature) problems.push(`${platform} の署名が空です`);
    const [, urlTag, file] = entry.url?.match(/\/releases\/download\/([^/]+)\/([^/]+)$/) ?? [];
    if (!file || decodeURIComponent(urlTag) !== tag) {
      problems.push(`${platform} の URL が ${tag} を指していません: ${entry.url}`);
    } else if (!uploaded.has(decodeURIComponent(file))) {
      problems.push(`${platform} のファイルがリリースにありません: ${file}`);
    }
  }
  if (![...uploaded].some((name) => name.endsWith(".dmg"))) problems.push(".dmg がありません");
  if (TAG_PATTERN.test(tag) && `app-v${latest.version}` !== tag) {
    problems.push(`latest.json の版 ${latest.version} がタグ ${tag} と違います`);
  }
  return problems;
}

/** A late build of an older version must not replace a newer Latest release. */
export function shouldBecomeLatest(tag, currentLatestTag) {
  const mine = tag.match(TAG_PATTERN);
  const current = currentLatestTag?.match(TAG_PATTERN);
  if (!mine) return false;
  if (!current) return true;
  for (let i = 1; i <= 3; i++) {
    if (Number(mine[i]) !== Number(current[i])) return Number(mine[i]) > Number(current[i]);
  }
  return true;
}

function gh(path, ...args) {
  // Release JSON lists every asset; the default 1 MB buffer fails with ENOBUFS.
  return execFileSync("gh", ["api", path, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function main() {
  const releaseId = process.argv[2];
  const repo = process.env.GITHUB_REPOSITORY;
  if (!releaseId || !repo) throw new Error("release id と GITHUB_REPOSITORY が必要です");

  const base = `repos/${repo}/releases`;
  const { tag_name: tag, draft } = JSON.parse(gh(`${base}/${releaseId}`));
  const assets = JSON.parse(gh(`${base}/${releaseId}/assets?per_page=100`));
  const manifest = assets.find((a) => a.name === "latest.json");
  const latest = manifest
    ? JSON.parse(gh(`${base}/assets/${manifest.id}`, "-H", "Accept: application/octet-stream"))
    : null;

  const problems = findProblems({ tag, assets, latest });
  if (problems.length > 0) {
    for (const problem of problems) console.error(`::error::${problem}`);
    process.exit(1);
  }

  // One page is enough: only the newest published app-v* releases matter here.
  const published = JSON.parse(gh(`${base}?per_page=100`)).filter(
    (r) => !r.draft && !r.prerelease && TAG_PATTERN.test(r.tag_name) && r.tag_name !== tag,
  );
  const makeLatest = published.every((r) => shouldBecomeLatest(tag, r.tag_name));
  console.log(`${tag}: 全OSのファイルが揃っています (draft=${draft}, make_latest=${makeLatest})`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `draft=${draft}\nmake_latest=${makeLatest}\n`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
