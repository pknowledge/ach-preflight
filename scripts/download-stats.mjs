#!/usr/bin/env node
/**
 * Reports installer download counts from GitHub Releases (server-side, no browser tracking,
 * not affected by ad blockers).
 *
 *   node scripts/download-stats.mjs                 # uses pknowledge/ach-preflight
 *   node scripts/download-stats.mjs owner/repo
 *   GITHUB_TOKEN=... node scripts/download-stats.mjs   # needed if the repo is private
 *
 * Note: GitHub only counts downloads of release ASSETS (the installers attached to a release).
 * Files served from website/downloads/ on GitHub Pages are NOT counted by GitHub.
 */
const INSTALLER = /\.(exe|msi|dmg|deb|appimage|rpm)$/i;

function platformOf(name) {
  if (/\.(exe|msi)$/i.test(name)) return 'windows';
  if (/\.dmg$/i.test(name)) return 'macos';
  if (/\.(deb|appimage|rpm)$/i.test(name)) return 'linux';
  return 'other';
}

/** @param {Array<any>} releases GitHub API "list releases" response */
export function summarizeReleases(releases) {
  const byPlatform = { windows: 0, macos: 0, linux: 0, other: 0 };
  const assets = [];
  let total = 0;
  for (const rel of Array.isArray(releases) ? releases : []) {
    for (const a of rel.assets || []) {
      if (!INSTALLER.test(a.name || '')) continue; // skip checksums, blockmaps, etc.
      const n = Number(a.download_count) || 0;
      const p = platformOf(a.name);
      byPlatform[p] += n;
      total += n;
      assets.push({ release: rel.tag_name || rel.name || '', draft: Boolean(rel.draft), file: a.name, platform: p, downloads: n });
    }
  }
  assets.sort((x, y) => y.downloads - x.downloads);
  return { total, byPlatform, assets };
}

async function main() {
  const repo = process.argv[2] || 'pknowledge/ach-preflight';
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'ach-preflight-download-stats' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=100`, { headers });
  if (!res.ok) {
    console.error(`GitHub API error ${res.status} for ${repo}. If the repo is private, set GITHUB_TOKEN.`);
    process.exit(1);
  }
  const s = summarizeReleases(await res.json());
  console.log(`Installer downloads for ${repo}: ${s.total}`);
  console.log(`  Windows ${s.byPlatform.windows} | macOS ${s.byPlatform.macos} | Linux ${s.byPlatform.linux}`);
  for (const a of s.assets) console.log(`  ${String(a.downloads).padStart(6)}  ${a.file}  (${a.release}${a.draft ? ', draft' : ''})`);
  if (!s.assets.length) console.log('  No installer assets found on any release yet.');
}

import { fileURLToPath } from 'node:url';
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
