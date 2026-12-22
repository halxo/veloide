#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { checkLiveUrl } from './live-check.mjs';

const registryPath = path.resolve(import.meta.dirname, '..', 'registry', 'toolchains.json');
const reg = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
const SHA256_RE = /^[a-f0-9]{64}$/;

let errors = 0;
let pinnedCount = 0;
let rollingCount = 0;
const fail = (msg) => {
  console.error('FAIL:', msg);
  errors++;
};

function checkAsset(asset, label) {
  if (!asset?.url || !asset.url.startsWith('https://')) {
    fail(`${label} has non-HTTPS URL: ${asset?.url}`);
  }
  if (asset?.rolling) {
    rollingCount++;
    return;
  }
  if (!asset?.sha256 || !SHA256_RE.test(asset.sha256)) {
    fail(`${label} is missing a valid 64-char SHA-256 digest`);
  } else {
    pinnedCount++;
  }
}

checkAsset(reg.qwen?.model, 'qwen.model');
for (const p of ['win32-x64', 'linux-x64', 'darwin-arm64', 'darwin-x64']) {
  checkAsset(reg.qwen?.runtime?.platforms?.[p], `qwen.runtime.${p}`);
}

const tcIds = new Set(Object.keys(reg.toolchains || {}));
if (tcIds.size < 18) {
  fail(`Expected at least 18 managed toolchains, found ${tcIds.size}`);
}

for (const [id, tc] of Object.entries(reg.toolchains)) {
  if (tc.id !== id) fail(`Toolchain key mismatch: ${id} vs ${tc.id}`);
  for (const dep of tc.dependsOn || []) {
    if (!tcIds.has(dep)) fail(`Toolchain ${id} depends on unknown toolchain ${dep}`);
  }
  const platforms = Object.entries(tc.platforms || {});
  if (platforms.length === 0) fail(`Toolchain ${id} has no platform URLs`);
  for (const [p, asset] of platforms) {
    checkAsset(asset, `${id}.${p}`);
  }
}

const langIds = new Set();
for (const lang of reg.languages || []) {
  if (langIds.has(lang.id)) fail(`Duplicate language id: ${lang.id}`);
  langIds.add(lang.id);
  if (lang.toolchain && !tcIds.has(lang.toolchain)) {
    fail(`Language ${lang.id} references unknown toolchain ${lang.toolchain}`);
  }
  if (!lang.extensions || lang.extensions.length === 0) {
    fail(`Language ${lang.id} has no extensions`);
  }
}

if (errors > 0) {
  console.error(`Registry validation failed with ${errors} error(s).`);
  process.exit(1);
}

console.log(
  `Registry OK: ${tcIds.size} toolchains, ${langIds.size} languages, ${pinnedCount} SHA-256 pinned (${rollingCount} rolling).`
);

if (process.argv.includes('--live')) {
  const urls = new Set([reg.qwen.model.url]);
  for (const p of Object.values(reg.qwen.runtime.platforms)) urls.add(p.url);
  for (const tc of Object.values(reg.toolchains)) {
    for (const asset of Object.values(tc.platforms || {})) urls.add(asset.url);
  }
  let liveErrors = 0;
  let blocked = 0;
  for (const url of urls) {
    const { state, detail } = await checkLiveUrl(url);
    if (state === 'dead') {
      console.error(`${detail} -> ${url}`);
      liveErrors++;
    } else if (state === 'blocked') {
      const prefix = process.env.GITHUB_ACTIONS ? '::warning::' : 'WARN: ';
      console.log(`${prefix}${detail} -> ${url} (host refused the check, so this URL is unverified)`);
      blocked++;
    }
  }
  if (liveErrors > 0) {
    console.error(`Live check failed for ${liveErrors} URL(s).`);
    process.exit(1);
  }
  console.log(`Live URL check OK: ${urls.size - blocked} of ${urls.size} URLs returned 2xx, ${blocked} unverified.`);
}
