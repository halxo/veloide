const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { ensureDir } = require('./paths.cjs');

const SHA256_RE = /^[a-f0-9]{64}$/i;

function getPlatformKey(platform = process.platform, arch = process.arch) {
  const normArch = arch === 'x64' || arch === 'arm64' ? arch : 'x64';
  return `${platform}-${normArch}`;
}

function validateRegistry(candidate, expectedSchemaVersion = 1) {
  if (!candidate || typeof candidate !== 'object') {
    return { ok: false, reason: 'Manifest is not an object' };
  }
  if (candidate.schemaVersion !== expectedSchemaVersion) {
    return {
      ok: false,
      reason: `Unsupported schemaVersion (${candidate.schemaVersion}, expected ${expectedSchemaVersion})`,
    };
  }
  if (!candidate.toolchains || typeof candidate.toolchains !== 'object') {
    return { ok: false, reason: 'Missing toolchains map' };
  }
  if (!Array.isArray(candidate.languages) || candidate.languages.length === 0) {
    return { ok: false, reason: 'Missing languages list' };
  }
  if (!candidate.qwen?.model?.url || !candidate.qwen?.runtime?.platforms) {
    return { ok: false, reason: 'Missing Qwen model/runtime configuration' };
  }

  // Enforce HTTPS URLs and valid SHA-256 hex strings if present
  const checkAsset = (asset, label) => {
    if (!asset || typeof asset.url !== 'string' || !asset.url.startsWith('https://')) {
      return `Invalid non-HTTPS URL for ${label}`;
    }
    if (asset.sha256 && !SHA256_RE.test(asset.sha256)) {
      return `Invalid SHA-256 format for ${label}`;
    }
    return null;
  };

  const qModelErr = checkAsset(candidate.qwen.model, 'qwen.model');
  if (qModelErr) return { ok: false, reason: qModelErr };
  for (const [p, asset] of Object.entries(candidate.qwen.runtime.platforms)) {
    const err = checkAsset(asset, `qwen.runtime.${p}`);
    if (err) return { ok: false, reason: err };
  }
  for (const [id, tc] of Object.entries(candidate.toolchains)) {
    for (const [p, asset] of Object.entries(tc.platforms || {})) {
      const err = checkAsset(asset, `${id}.${p}`);
      if (err) return { ok: false, reason: err };
    }
  }

  return { ok: true };
}

function loadRegistry(paths) {
  const bundledPath = path.join(__dirname, '..', 'registry', 'toolchains.json');
  const bundled = JSON.parse(fs.readFileSync(bundledPath, 'utf8'));

  if (paths && paths.registryCacheFile && fs.existsSync(paths.registryCacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(paths.registryCacheFile, 'utf8'));
      const valid = validateRegistry(cached, bundled.schemaVersion);
      if (valid.ok && cached.updatedAt && cached.updatedAt >= bundled.updatedAt) {
        return cached;
      }
    } catch {
      // Fall back to bundled manifest
    }
  }

  return bundled;
}

function fetchJson(url, timeoutMs = 8000, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      reject(new Error(`Invalid registry URL: ${url}`));
      return;
    }

    const client = parsed.protocol === 'http:' ? http : https;
    const req = client.get(
      parsed,
      {
        headers: {
          'User-Agent': 'VeloIde/1.0 (+https://github.com/halxo/veloide)',
          Accept: 'application/json',
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error('Too many redirects fetching registry'));
            return;
          }
          const next = new URL(res.headers.location, parsed).toString();
          fetchJson(next, timeoutMs, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`Registry fetch returned HTTP ${status}`));
          return;
        }
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (raw.length < 2 * 1024 * 1024) raw += chunk;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(raw));
          } catch (err) {
            reject(new Error(`Invalid JSON in remote registry: ${err.message}`));
          }
        });
      }
    );

    req.on('error', reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Registry refresh timed out'));
    });
  });
}

function applyRegistryUpdate(target, next) {
  target.updatedAt = next.updatedAt;
  target.remoteUrl = next.remoteUrl || target.remoteUrl;
  target.toolchains = next.toolchains;
  target.languages = next.languages;
  target.projectDetectors = next.projectDetectors;
  if (next.qwen && target.qwen) {
    target.qwen.model = next.qwen.model;
    target.qwen.runtime = next.qwen.runtime;
  } else {
    target.qwen = next.qwen;
  }
}

/**
 * Fetches the live toolchain registry from `remoteUrl`, validates schema & URLs,
 * persists atomically to `paths.registryCacheFile`, and updates `currentRegistry` in place.
 */
async function refreshRegistry(paths, currentRegistry, options = {}) {
  const url = options.remoteUrl || currentRegistry?.remoteUrl;
  const timeoutMs = options.timeoutMs || 8000;
  const force = Boolean(options.force);
  const previousUpdatedAt = currentRegistry?.updatedAt || '';

  if (!url) {
    return { ok: false, updated: false, error: 'No remoteUrl configured in registry' };
  }

  try {
    const remote = await fetchJson(url, timeoutMs);
    const valid = validateRegistry(remote, currentRegistry?.schemaVersion || 1);
    if (!valid.ok) {
      return { ok: false, updated: false, error: valid.reason };
    }

    const isNewer = Boolean(remote.updatedAt && remote.updatedAt > previousUpdatedAt);
    const shouldApply = force || isNewer || remote.updatedAt === previousUpdatedAt;

    if (shouldApply) {
      applyRegistryUpdate(currentRegistry, remote);
      if (paths && paths.registryCacheFile) {
        ensureDir(path.dirname(paths.registryCacheFile));
        const tmp = `${paths.registryCacheFile}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(remote, null, 2), 'utf8');
        fs.renameSync(tmp, paths.registryCacheFile);
      }
    }

    return {
      ok: true,
      updated: isNewer,
      updatedAt: remote.updatedAt,
      previousUpdatedAt,
      toolchainCount: Object.keys(remote.toolchains || {}).length,
      languageCount: (remote.languages || []).length,
    };
  } catch (err) {
    return {
      ok: false,
      updated: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function detectLanguage(registry, options = {}) {
  const { filePath = '', content = '', explicitLanguageId = null } = options;

  if (explicitLanguageId) {
    const found = registry.languages.find((l) => l.id === explicitLanguageId);
    if (found) return found;
  }

  if (filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext) {
      const byExt = registry.languages.find((l) => (l.extensions || []).includes(ext));
      if (byExt) return byExt;
    }
  }

  // Shebang detection for scripts without an extension
  if (content && content.startsWith('#!')) {
    const firstLine = content.split(/\r?\n/, 1)[0].toLowerCase();
    for (const lang of registry.languages) {
      for (const sb of lang.shebangs || []) {
        if (firstLine.includes(sb)) {
          return lang;
        }
      }
    }
  }

  return null;
}

/**
 * Walks up from a file's directory (capped at workspaceRoot or 3 levels) looking for:
 *  1. `.veloide/run` one-line user override
 *  2. Standard project files (`Cargo.toml`, `go.mod`, `build.zig`, `*.csproj`, `Makefile`, etc.)
 */
function detectProjectRun(registry, filePath, workspaceRoot = null) {
  if (!filePath) return null;

  const fileDir = path.dirname(path.resolve(filePath));
  const stopDir = workspaceRoot ? path.resolve(workspaceRoot) : null;
  let current = fileDir;

  for (let depth = 0; depth < 4; depth++) {
    const overrideFile = path.join(current, '.veloide', 'run');
    if (fs.existsSync(overrideFile)) {
      const raw = fs.readFileSync(overrideFile, 'utf8').trim();
      if (raw) {
        return {
          kind: 'override',
          projectRoot: current,
          shellCommand: raw,
          source: '.veloide/run',
        };
      }
    }

    for (const detector of registry.projectDetectors || []) {
      const candidate = path.join(current, detector.file);
      if (fs.existsSync(candidate)) {
        const ext = path.extname(filePath).toLowerCase();
        const lang = registry.languages.find((l) => l.id === detector.language);
        const matchesLang = !lang || (lang.extensions || []).includes(ext);
        if (matchesLang) {
          return {
            kind: 'project',
            projectRoot: current,
            detectorFile: detector.file,
            language: detector.language,
            toolchain: detector.toolchain,
            cmd: detector.cmd,
          };
        }
      }
    }

    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.cs' || ext === '.fs') {
      try {
        const entries = fs.readdirSync(current);
        const proj = entries.find((f) => f.endsWith('.csproj') || f.endsWith('.fsproj'));
        if (proj) {
          return {
            kind: 'project',
            projectRoot: current,
            detectorFile: proj,
            language: ext === '.fs' ? 'fsharp' : 'csharp',
            toolchain: 'dotnet',
            cmd: ['dotnet', 'run'],
          };
        }
      } catch {
        // ignore
      }
    }

    if (stopDir && current === stopDir) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return null;
}

function getPlatformAsset(toolchain, platformKey = getPlatformKey()) {
  if (!toolchain || !toolchain.platforms) return null;
  return toolchain.platforms[platformKey] || toolchain.platforms.all || null;
}

module.exports = {
  getPlatformKey,
  validateRegistry,
  loadRegistry,
  refreshRegistry,
  detectLanguage,
  detectProjectRun,
  getPlatformAsset,
};
