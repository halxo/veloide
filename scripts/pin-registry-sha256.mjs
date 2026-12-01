#!/usr/bin/env node
/**
 * Pins SHA-256 digests for every versioned toolchain and runtime asset in
 * registry/toolchains.json. Uses GitHub Release asset digests when available,
 * and falls back to streaming SHA-256 computation over HTTPS for other hosts.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const registryPath = path.resolve(import.meta.dirname, '..', 'registry', 'toolchains.json');
const reg = JSON.parse(fs.readFileSync(registryPath, 'utf8'));

const ghReleaseCache = new Map();

function getGitHubDigest(url) {
  const m = url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/(.+)$/);
  if (!m) return null;
  const [, owner, repo, rawTag, rawFilename] = m;
  const tag = decodeURIComponent(rawTag);
  const filename = decodeURIComponent(rawFilename);
  const cacheKey = `${owner}/${repo}@${tag}`;

  if (!ghReleaseCache.has(cacheKey)) {
    try {
      const out = execFileSync(
        'gh',
        ['api', `repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      );
      ghReleaseCache.set(cacheKey, JSON.parse(out));
    } catch {
      ghReleaseCache.set(cacheKey, null);
    }
  }

  const release = ghReleaseCache.get(cacheKey);
  if (!release || !Array.isArray(release.assets)) return null;
  const asset = release.assets.find((a) => a.name === filename);
  if (asset && typeof asset.digest === 'string' && asset.digest.startsWith('sha256:')) {
    return asset.digest.slice('sha256:'.length).toLowerCase();
  }
  return null;
}

async function streamSha256(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  for await (const chunk of res.body) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest('hex'), size: bytes };
}

// Mark unversioned rolling binaries explicitly so they aren't broken by upstream updates
for (const rollingId of ['rust', 'busybox']) {
  const tc = reg.toolchains[rollingId];
  if (tc && tc.platforms) {
    for (const asset of Object.values(tc.platforms)) {
      asset.rolling = true;
    }
  }
}

const targets = [];
for (const [p, asset] of Object.entries(reg.qwen.runtime.platforms)) {
  if (!asset.sha256 && !asset.rolling) {
    targets.push({ label: `qwen.runtime.${p}`, asset });
  }
}
for (const [id, tc] of Object.entries(reg.toolchains)) {
  for (const [p, asset] of Object.entries(tc.platforms)) {
    if (!asset.sha256 && !asset.rolling) {
      targets.push({ label: `${id}.${p}`, asset });
    }
  }
}

console.log(`Pinning SHA-256 for ${targets.length} versioned assets...`);

const needStream = [];
let ghPinned = 0;

for (const item of targets) {
  const digest = getGitHubDigest(item.asset.url);
  if (digest) {
    item.asset.sha256 = digest;
    ghPinned++;
  } else {
    needStream.push(item);
  }
}

console.log(`Resolved ${ghPinned} via GitHub Releases API; streaming ${needStream.length} remaining...`);

const CONCURRENCY = 6;
let idx = 0;
async function worker() {
  while (idx < needStream.length) {
    const item = needStream[idx++];
    const { sha256, size } = await streamSha256(item.asset.url);
    item.asset.sha256 = sha256;
    if (!item.asset.size || Math.abs(item.asset.size - size) > 1024 * 1024) {
      item.asset.size = size;
    }
    console.log(`  pinned ${item.label}: ${sha256.slice(0, 12)}... (${(size / 1048576).toFixed(1)} MB)`);
  }
}

await Promise.all(Array.from({ length: Math.min(CONCURRENCY, needStream.length) }, () => worker()));

reg.updatedAt = new Date().toISOString().slice(0, 10);
fs.writeFileSync(registryPath, `${JSON.stringify(reg, null, 2)}\n`, 'utf8');
console.log(`Done! Updated ${registryPath} (updatedAt=${reg.updatedAt}).`);
