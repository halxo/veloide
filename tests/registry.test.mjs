import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  loadRegistry,
  refreshRegistry,
  validateRegistry,
  detectLanguage,
  detectProjectRun,
} = require('../electron/registry.cjs');
const { resolvePaths, ensureDataDirs } = require('../electron/paths.cjs');

test('detects languages across extensions and shebangs', () => {
  const reg = loadRegistry();
  assert.ok(reg.languages.length >= 45);
  assert.ok(Object.keys(reg.toolchains).length >= 20);
  assert.equal(validateRegistry(reg).ok, true);

  assert.equal(detectLanguage(reg, { filePath: 'main.c' })?.id, 'c');
  assert.equal(detectLanguage(reg, { filePath: 'main.cpp' })?.id, 'cpp');
  assert.equal(detectLanguage(reg, { filePath: 'main.rs' })?.id, 'rust');
  assert.equal(detectLanguage(reg, { filePath: 'main.go' })?.id, 'go');
  assert.equal(detectLanguage(reg, { filePath: 'app.ts' })?.id, 'typescript');
  assert.equal(detectLanguage(reg, { filePath: 'Program.cs' })?.id, 'csharp');
  assert.equal(detectLanguage(reg, { filePath: 'query.sql' })?.id, 'sql');
  assert.equal(detectLanguage(reg, { filePath: 'main.zig' })?.id, 'zig');
  assert.equal(detectLanguage(reg, { filePath: 'script.lua' })?.id, 'lua');

  // Shebang fallback when file has no extension
  assert.equal(
    detectLanguage(reg, { filePath: 'my-script', content: '#!/usr/bin/env python3\nprint(1)\n' })?.id,
    'python'
  );
  assert.equal(
    detectLanguage(reg, { filePath: 'runme', content: '#!/bin/bash\necho ok\n' })?.id,
    'shell'
  );
});

test('detects project files and .veloide/run overrides', () => {
  const reg = loadRegistry();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'veloide-proj-'));
  try {
    const srcDir = path.join(root, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    const rsFile = path.join(srcDir, 'main.rs');
    fs.writeFileSync(path.join(root, 'Cargo.toml'), '[package]\nname="demo"\n');
    fs.writeFileSync(rsFile, 'fn main() {}\n');

    const cargoProj = detectProjectRun(reg, rsFile, root);
    assert.equal(cargoProj?.kind, 'project');
    assert.equal(cargoProj?.detectorFile, 'Cargo.toml');
    assert.deepEqual(cargoProj?.cmd, ['cargo', 'run']);

    // .veloide/run takes highest priority
    fs.mkdirSync(path.join(root, '.veloide'), { recursive: true });
    fs.writeFileSync(path.join(root, '.veloide', 'run'), 'cargo run --release\n');
    const override = detectProjectRun(reg, rsFile, root);
    assert.equal(override?.kind, 'override');
    assert.equal(override?.shellCommand, 'cargo run --release');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('refreshes live registry over HTTP, caches to disk, and rejects invalid manifests', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'veloide-reg-'));
  const paths = resolvePaths({ env: { VELOIDE_DATA_DIR: path.join(root, 'data') } });
  ensureDataDirs(paths);

  const current = loadRegistry(paths);
  const newerManifest = structuredClone(current);
  newerManifest.updatedAt = '2099-01-01';

  const invalidManifest = structuredClone(current);
  invalidManifest.qwen.model.url = 'http://insecure.example.com/model.gguf';

  let mode = 'valid';
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(mode === 'valid' ? newerManifest : invalidManifest));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/toolchains.json`;

  try {
    // 1. Rejects non-HTTPS asset URLs cleanly without corrupting current registry
    mode = 'invalid';
    const badRes = await refreshRegistry(paths, current, { remoteUrl: url });
    assert.equal(badRes.ok, false);
    assert.match(badRes.error, /non-HTTPS/i);
    assert.notEqual(current.updatedAt, '2099-01-01');

    // 2. Accepts newer valid manifest, updates in-memory registry & writes cache file
    mode = 'valid';
    const okRes = await refreshRegistry(paths, current, { remoteUrl: url });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.updated, true);
    assert.equal(current.updatedAt, '2099-01-01');
    assert.ok(fs.existsSync(paths.registryCacheFile));

    // 3. Subsequent loadRegistry(paths) picks up the cached manifest
    const reloaded = loadRegistry(paths);
    assert.equal(reloaded.updatedAt, '2099-01-01');
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
