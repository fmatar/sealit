import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  EMPTY_TREE_SHA,
  fileExists,
  hasBranch,
  readBlobs,
  readChangeSet,
  readFileSafe,
  parseCommandArgv,
  resolveInsideRepo,
  writeFileAtomic,
  withFileLock
} from './git.mjs';
import {
  ADOPTION_LEVEL_DESCRIPTIONS,
  ADOPTION_LEVEL_NAMES,
  COMMAND_KEYS,
  CONFIG_SCHEMA_KEYS,
  DEFAULT_CI_RUNS_ON,
  DEFAULT_QUALITY_GATE_CHECK,
  DEFAULT_QUALITY_THRESHOLDS,
  detectStack,
  generateConfig,
  migrateConfigObject,
  parseAdoptionLevel,
  upgradeConfigToV010
} from './stack.mjs';
import { globSegmentToRegex, stableJson } from './io.mjs';

export {
  ADOPTION_LEVEL_DESCRIPTIONS,
  ADOPTION_LEVEL_NAMES,
  CONFIG_SCHEMA_KEYS,
  DEFAULT_CI_RUNS_ON,
  DEFAULT_QUALITY_GATE_CHECK,
  DEFAULT_QUALITY_THRESHOLDS,
  detectStack,
  generateConfig,
  migrateConfigObject,
  parseAdoptionLevel,
  stableJson,
  upgradeConfigToV010
};

export const STABLE_MUTANT_ID_RE = /^[A-Za-z0-9_-]+@\d+:\d+#[0-9a-f]{8}$/;

function pushUnknownKeys(obj, allowed, scope, errors) {
  const allowSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowSet.has(key)) {
      errors.push(`Unknown configuration key '${scope ? `${scope}.${key}` : key}'.`);
    }
  }
}

export function resolveConfigPath(repoRoot = '.', customConfigPath = null) {
  if (customConfigPath) {
    return path.isAbsolute(customConfigPath) ? customConfigPath : resolveInsideRepo(repoRoot, customConfigPath);
  }
  const primary = path.resolve(repoRoot, '.agent/sealit-config.json');
  const legacy = path.resolve(repoRoot, '.agent/sdlc-config.json');
  return fileExists(primary) || !fileExists(legacy) ? primary : legacy;
}

export function loadConfig(repoRoot = '.', customConfigPath = null) {
  const cfgPath = resolveConfigPath(repoRoot, customConfigPath);
  if (!fileExists(cfgPath)) {
    return { config: generateConfig(repoRoot), warnings: [], migrated: false, exists: false };
  }
  const rawText = readFileSafe(cfgPath);
  if (rawText === null) {
    throw new Error(`Unable to read configuration file at '${cfgPath}'.`);
  }
  const parsed = JSON.parse(rawText);
  const migrated = migrateConfigObject(parsed);
  return { ...migrated, exists: true };
}

export function validateConfigFile(repoRoot = '.', customConfigPath = null) {
  const errors = [];
  let cfgPath;
  try {
    cfgPath = resolveConfigPath(repoRoot, customConfigPath);
  } catch (err) {
    return { valid: false, errors: [err.message], warnings: [], config: null };
  }

  if (!fileExists(cfgPath)) {
    return { valid: false, errors: [`Missing configuration file: ${cfgPath}`], warnings: [], config: null };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch (err) {
    return { valid: false, errors: [`Invalid JSON in ${cfgPath}: ${err.message}`], warnings: [], config: null };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, errors: ['Configuration root must be a JSON object.'], warnings: [], config: null };
  }
  pushUnknownKeys(parsed, CONFIG_SCHEMA_KEYS.root, '', errors);

  if (typeof parsed.version !== 'string' || !parsed.version.trim()) {
    errors.push('Configuration requires a non-empty string "version".');
  }
  if (parsed.level !== undefined && (!Number.isInteger(parsed.level) || parsed.level < 0 || parsed.level > 3)) {
    errors.push('"level" must be an integer between 0 and 3.');
  }
  if (parsed.branching !== undefined && parsed.branching !== 'trunk' && parsed.branching !== 'gitflow') {
    errors.push('"branching" must be "trunk" or "gitflow".');
  }
  if (parsed.receipts !== undefined) {
    if (!parsed.receipts || typeof parsed.receipts !== 'object' || Array.isArray(parsed.receipts)) {
      errors.push('"receipts" must be an object.');
    } else {
      pushUnknownKeys(parsed.receipts, CONFIG_SCHEMA_KEYS.receipts, 'receipts', errors);
      if (parsed.receipts.requireForDocsOnly !== undefined && typeof parsed.receipts.requireForDocsOnly !== 'boolean') {
        errors.push('receipts.requireForDocsOnly must be a boolean.');
      }
      if (parsed.receipts.storage !== undefined && !['notes', 'records', 'both'].includes(parsed.receipts.storage)) {
        errors.push('receipts.storage must be "notes", "records", or "both".');
      }
    }
  }

  if (parsed.ci !== undefined) {
    if (!parsed.ci || typeof parsed.ci !== 'object' || Array.isArray(parsed.ci)) {
      errors.push('"ci" must be an object.');
    } else {
      pushUnknownKeys(parsed.ci, CONFIG_SCHEMA_KEYS.ci, 'ci', errors);
      if (parsed.ci.checkName !== undefined && (typeof parsed.ci.checkName !== 'string' || !parsed.ci.checkName.trim() || /[\r\n]/.test(parsed.ci.checkName))) {
        errors.push('ci.checkName must be a non-empty single-line string.');
      }
      if (parsed.ci.runsOn !== undefined) {
        const okStr = (s) => typeof s === 'string' && Boolean(s.trim()) && !/[\r\n\u0000-\u001f\u007f]/.test(s);
        const okRunsOn = okStr(parsed.ci.runsOn) || (Array.isArray(parsed.ci.runsOn) && parsed.ci.runsOn.length > 0 && parsed.ci.runsOn.every(okStr));
        if (!okRunsOn) errors.push('ci.runsOn must be a single-line string or non-empty array of single-line strings.');
      }
    }
  }

  if (parsed.archlens !== undefined) {
    if (!parsed.archlens || typeof parsed.archlens !== 'object' || Array.isArray(parsed.archlens)) {
      errors.push('"archlens" must be an object.');
    } else {
      pushUnknownKeys(parsed.archlens, CONFIG_SCHEMA_KEYS.archlens, 'archlens', errors);
      if (parsed.archlens.enabled !== undefined && typeof parsed.archlens.enabled !== 'boolean') {
        errors.push('archlens.enabled must be a boolean.');
      }
      if (parsed.archlens.policyPath !== undefined) {
        if (typeof parsed.archlens.policyPath !== 'string' || !parsed.archlens.policyPath.trim()) {
          errors.push('archlens.policyPath must be a non-empty string.');
        } else {
          try {
            resolveInsideRepo(repoRoot, parsed.archlens.policyPath);
          } catch (err) {
            errors.push(`archlens.policyPath invalid: ${err.message}`);
          }
        }
      }
    }
  }

  const migrated = migrateConfigObject(parsed);
  const extraWarnings = [];

  if (!Array.isArray(parsed.modules) || parsed.modules.length < 1) {
    errors.push('Configuration "modules" must be an array containing at least one module.');
  } else {
    const seenModNames = new Set();
    parsed.modules.forEach((mod, idx) => {
      const label = `modules[${idx}]`;
      if (!mod || typeof mod !== 'object' || Array.isArray(mod)) {
        errors.push(`${label} must be an object.`);
        return;
      }
      pushUnknownKeys(mod, CONFIG_SCHEMA_KEYS.module, label, errors);
      if (typeof mod.name !== 'string' || !mod.name.trim()) {
        errors.push(`${label}.name must be a non-empty string.`);
      } else if (seenModNames.has(mod.name.trim())) {
        errors.push(`Duplicate module name '${mod.name.trim()}' at ${label}.name.`);
      } else {
        seenModNames.add(mod.name.trim());
      }
      if (mod.language !== undefined && (typeof mod.language !== 'string' || !mod.language.trim())) {
        errors.push(`${label}.language must be a non-empty string.`);
      }
      if (typeof mod.path !== 'string' || !mod.path.trim()) {
        errors.push(`${label}.path must be a non-empty string.`);
      } else {
        try {
          resolveInsideRepo(repoRoot, mod.path);
        } catch (err) {
          errors.push(`${label}.path invalid: ${err.message}`);
        }
      }
      if (!mod.commands || typeof mod.commands !== 'object' || Array.isArray(mod.commands)) {
        errors.push(`${label}.commands must be an object.`);
      } else {
        pushUnknownKeys(mod.commands, CONFIG_SCHEMA_KEYS.commands, `${label}.commands`, errors);
        for (const cmdKey of COMMAND_KEYS) {
          const spec = mod.commands[cmdKey];
          if (spec === undefined || spec === null) continue;
          try {
            parseCommandArgv(spec);
          } catch (err) {
            errors.push(`${label}.commands.${cmdKey} invalid: ${err.message}`);
          }
        }
        if (mod.commands.coverageFile !== undefined && mod.commands.coverageFile !== null) {
          if (typeof mod.commands.coverageFile !== 'string' || !mod.commands.coverageFile.trim()) {
            errors.push(`${label}.commands.coverageFile must be a non-empty string or null.`);
          } else {
            try {
              const absMod = mod.path && mod.path !== '.' ? resolveInsideRepo(repoRoot, mod.path) : path.resolve(repoRoot);
              resolveInsideRepo(absMod, mod.commands.coverageFile);
            } catch (err) {
              errors.push(`${label}.commands.coverageFile invalid: ${err.message}`);
            }
          }
        }
      }

      if (mod.thresholds !== undefined) {
        if (!mod.thresholds || typeof mod.thresholds !== 'object' || Array.isArray(mod.thresholds)) {
          errors.push(`${label}.thresholds must be an object.`);
        } else {
          pushUnknownKeys(mod.thresholds, CONFIG_SCHEMA_KEYS.thresholds, `${label}.thresholds`, errors);
          for (const tKey of ['diffCoverage', 'mutationScore']) {
            const tv = mod.thresholds[tKey];
            if (tv === undefined || tv === null) continue;
            if (typeof tv !== 'number' || !Number.isFinite(tv) || tv < 0 || tv > 100) {
              errors.push(`${label}.thresholds.${tKey} must be a number between 0 and 100 or null.`);
            }
          }
        }
      }

      const migMod = migrated.config?.modules?.[idx];
      if (migMod) {
        if (typeof migMod.thresholds?.diffCoverage === 'number' && !migMod.commands?.coverage) {
          errors.push(`${label}.thresholds.diffCoverage requires ${label}.commands.coverage (threshold without command is invalid).`);
        }
        if (typeof migMod.thresholds?.mutationScore === 'number' && !migMod.commands?.mutation) {
          errors.push(`${label}.thresholds.mutationScore requires ${label}.commands.mutation (threshold without command is invalid).`);
        }
      }
    });
  }

  if (parsed.exemptions !== undefined) {
    if (!Array.isArray(parsed.exemptions)) {
      errors.push('"exemptions" must be an array.');
    } else {
      parsed.exemptions.forEach((ex, idx) => {
        if (!ex || typeof ex !== 'object' || Array.isArray(ex)) {
          errors.push(`exemptions[${idx}] must be an object.`);
          return;
        }
        pushUnknownKeys(ex, CONFIG_SCHEMA_KEYS.exemption, `exemptions[${idx}]`, errors);
        if (typeof ex.id !== 'string' || !ex.id.trim()) {
          errors.push(`exemptions[${idx}].id must be non-empty.`);
        } else if (!STABLE_MUTANT_ID_RE.test(ex.id.trim())) {
          extraWarnings.push(`Legacy exemption id '${ex.id}' in '${ex.file || ''}' ignored; use '<mutatorName>@<line>:<col>#<sha256[0:8]>'.`);
        }
        if (typeof ex.file !== 'string' || !ex.file.trim()) {
          errors.push(`exemptions[${idx}].file must be non-empty.`);
        } else {
          try {
            resolveInsideRepo(repoRoot, ex.file);
          } catch (err) {
            errors.push(`exemptions[${idx}].file invalid: ${err.message}`);
          }
        }
        if (typeof ex.reason !== 'string' || ex.reason.trim().length < 5) {
          errors.push(`exemptions[${idx}].reason must be at least 5 characters.`);
        }
        if (ex.addedAt !== undefined && typeof ex.addedAt !== 'string') {
          errors.push(`exemptions[${idx}].addedAt must be a string.`);
        }
      });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings: [...migrated.warnings, ...extraWarnings],
    config: errors.length === 0 ? migrated.config : null
  };
}

export function formatMutantIdentity(mut) {
  const name = String(mut?.mutatorName || '').trim();
  const line = mut?.location?.start?.line;
  const col = mut?.location?.start?.column;
  if (!name || !Number.isInteger(line) || line < 1 || !Number.isInteger(col) || col < 0) return null;
  const hash = crypto.createHash('sha256').update(String(mut?.replacement ?? ''), 'utf8').digest('hex').slice(0, 8);
  return `${name}@${line}:${col}#${hash}`;
}

export function resolveActiveExemptions(exemptions = []) {
  const activeSet = new Set();
  const warnings = [];
  for (const ex of Array.isArray(exemptions) ? exemptions : []) {
    if (!ex || typeof ex !== 'object') continue;
    const id = String(ex.id || '').trim();
    const file = String(ex.file || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!id || !file) continue;
    if (!STABLE_MUTANT_ID_RE.test(id)) {
      warnings.push(`Legacy mutant exemption id '${id}' in '${file}' ignored; use '<mutatorName>@<line>:<col>#<sha256[0:8]>'.`);
      continue;
    }
    activeSet.add(`${file}::${id}`);
  }
  return { activeSet, warnings };
}

export function matchesMutatePatterns(relFile, patterns) {
  let matched = false;
  for (const raw of patterns) {
    const neg = raw.startsWith('!');
    const clean = (neg ? raw.slice(1) : raw).replace(/\\/g, '/').replace(/^\.\//, '').replace(/:\d+(?:-\d+)?$/, '');
    const braces = [];
    const withPlaceholders = clean.replace(/\{([^{}]+)\}/g, (_, g) => {
      const idx = braces.push(g.split(',').map(globSegmentToRegex).join('|')) - 1;
      return `\0B${idx}\0`;
    });
    const re = new RegExp(
      '^' +
        globSegmentToRegex(withPlaceholders).replace(/\0B(\d+)\0/g, (_, idx) => `(?:${braces[Number(idx)]})`) +
        '$'
    );
    if (re.test(relFile)) matched = !neg;
  }
  return matched;
}

export function listExemptions(repoRoot = '.') {
  const { config } = loadConfig(repoRoot);
  return Array.isArray(config?.exemptions) ? config.exemptions : [];
}

export function addExemption({ id, file, reason, repoRoot = '.' } = {}) {
  let cleanId = String(id || '').trim();
  const cleanFile = String(file || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const cleanReason = String(reason || '').trim();
  if (!cleanId) throw new Error('Exemption requires a non-empty mutant id.');
  resolveInsideRepo(repoRoot, cleanFile);
  if (cleanReason.length < 5) {
    throw new Error('Exemption requires a reason of at least 5 characters.');
  }
  if (!STABLE_MUTANT_ID_RE.test(cleanId)) {
    const modDirs = new Set(['.']);
    try {
      const { config } = loadConfig(repoRoot);
      for (const m of config?.modules || []) {
        const d = String(m?.path || '.').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '') || '.';
        modDirs.add(d);
      }
    } catch {}
    for (const modDir of modDirs) {
      const repPath = path.resolve(repoRoot, modDir === '.' ? 'reports/mutation/mutation.json' : `${modDir}/reports/mutation/mutation.json`);
      if (!fileExists(repPath)) continue;
      try {
        const rep = JSON.parse(fs.readFileSync(repPath, 'utf8'));
        for (const [rawFile, fileObj] of Object.entries(rep?.files || {})) {
          const normRep = rawFile.replace(/\\/g, '/').replace(/^\.\//, '');
          const modPrefixed = modDir === '.' ? normRep : `${modDir}/${normRep}`;
          if (normRep === cleanFile || modPrefixed === cleanFile || (path.isAbsolute(rawFile) && normRep.endsWith(`/${cleanFile}`))) {
            const hit = (fileObj?.mutants || []).find((m) => String(m.id) === cleanId);
            const derived = hit ? formatMutantIdentity(hit) : null;
            if (derived) { cleanId = derived; break; }
          }
        }
      } catch {}
      if (STABLE_MUTANT_ID_RE.test(cleanId)) break;
    }
    if (!STABLE_MUTANT_ID_RE.test(cleanId)) {
      throw new Error(`Exemption id '${cleanId}' must match '<mutatorName>@<line>:<col>#<sha256[0:8]>'.`);
    }
  }

  const cfgPath = resolveConfigPath(repoRoot);
  const lockPath = path.resolve(repoRoot, '.agent/.sealit-config.lock');
  return withFileLock(lockPath, () => {
    const base = fileExists(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : generateConfig(repoRoot);
    const list = Array.isArray(base.exemptions) ? [...base.exemptions] : [];
    const entry = {
      id: cleanId,
      file: cleanFile,
      reason: cleanReason,
      addedAt: new Date().toISOString()
    };
    const existingIdx = list.findIndex((e) => e.id === cleanId && e.file === cleanFile);
    if (existingIdx !== -1) list[existingIdx] = entry;
    else list.push(entry);
    base.exemptions = list;
    writeFileAtomic(cfgPath, JSON.stringify(base, null, 2) + '\n');
    return { success: true, exemption: entry };
  });
}

function parseJsonSafe(raw) {
  if (raw === null || raw === undefined) return { ok: false, present: false, value: null };
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? { ok: true, present: true, value } : { ok: false, present: true, value: null };
  } catch {
    return { ok: false, present: true, value: null };
  }
}

function normModDir(modPath) {
  const clean = String(modPath || '.').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return clean || '.';
}

function mergeStrykerPolicy(baseParsed, headParsed, relPath, addTrigger) {
  if (!baseParsed.present && !headParsed.present) return null;
  if (headParsed.present && !headParsed.ok) {
    addTrigger(relPath);
    return baseParsed.ok ? structuredClone(baseParsed.value) : null;
  }
  const normPos = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '');
  const normNeg = (p) => `!${String(p).slice(1).replace(/\\/g, '/').replace(/^\.\//, '')}`;
  const stripMut = ({ mutate: _m, ...rest }) => rest;
  if (!baseParsed.ok) {
    const eff = structuredClone(headParsed.value);
    if (Array.isArray(eff.mutate)) {
      if (eff.mutate.some((p) => String(p).startsWith('!'))) addTrigger(relPath);
      eff.mutate = [...new Set(eff.mutate.filter((p) => !String(p).startsWith('!')).map(normPos))];
    }
    if (stableJson(stripMut(eff)) !== '{}') addTrigger(relPath);
    return eff;
  }
  if (!headParsed.present) {
    addTrigger(relPath);
    return structuredClone(baseParsed.value);
  }
  const eff = structuredClone(headParsed.value);
  const bHasMut = Array.isArray(baseParsed.value.mutate);
  const hHasMut = Array.isArray(headParsed.value.mutate);
  if (!bHasMut && hHasMut) {
    addTrigger(relPath);
    delete eff.mutate;
  } else if (bHasMut || hHasMut) {
    const bMut = bHasMut ? baseParsed.value.mutate : [];
    const hMut = hHasMut ? headParsed.value.mutate : [];
    const bPos = [...new Set(bMut.filter((p) => !String(p).startsWith('!')).map(normPos))];
    const hPos = [...new Set(hMut.filter((p) => !String(p).startsWith('!')).map(normPos))];
    const bNegSet = new Set(bMut.filter((p) => String(p).startsWith('!')).map(normNeg));
    const hNeg = [...new Set(hMut.filter((p) => String(p).startsWith('!')).map(normNeg))];
    if (!hHasMut || bPos.some((p) => !hPos.includes(p)) || hNeg.some((n) => !bNegSet.has(n))) addTrigger(relPath);
    const hNegSet = new Set(hNeg);
    const bNorm = bMut.map((p) => (String(p).startsWith('!') ? normNeg(p) : normPos(p))).filter((p) => !p.startsWith('!') || hNegSet.has(p));
    const bPosSet = new Set(bPos);
    eff.mutate = [...bNorm, ...hPos.filter((p) => !bPosSet.has(p))];
  }
  if (stableJson(stripMut(baseParsed.value)) !== stableJson(stripMut(headParsed.value))) {
    addTrigger(relPath);
    if (baseParsed.value.mutator?.excludedMutations !== undefined) {
      const bExcl = new Set(Array.isArray(baseParsed.value.mutator.excludedMutations) ? baseParsed.value.mutator.excludedMutations : []);
      const hExcl = Array.isArray(eff.mutator?.excludedMutations) ? eff.mutator.excludedMutations : [];
      eff.mutator = { ...(eff.mutator || {}), excludedMutations: hExcl.filter((x) => bExcl.has(x)) };
    } else if (eff.mutator?.excludedMutations) {
      eff.mutator = { ...eff.mutator, excludedMutations: [] };
    }
    if (baseParsed.value.ignorePatterns !== undefined) eff.ignorePatterns = structuredClone(baseParsed.value.ignorePatterns);
    else delete eff.ignorePatterns;
    if (baseParsed.value.ignoreStatic !== true) eff.ignoreStatic = Boolean(baseParsed.value.ignoreStatic);
  }
  return eff;
}

export function isVendoredEnginePath(relPath = '') {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase().startsWith('.agent/scripts/');
}

export const ENGINE_OWNER_NAMES = Object.freeze(new Set(['@sealit/cli', 'sealit', '@fmatar/sealit', '@fmatar/agentic-sdlc']));

function hasEngineOwnerManifest(pkg, markerExists) {
  if (!ENGINE_OWNER_NAMES.has(pkg?.name)) return false;
  return Boolean(
    markerExists ||
      pkg?.bin?.sealit === 'bin/sealit.mjs' ||
      pkg?.main === './.agent/scripts/sealit-engine.mjs' ||
      pkg?.main === './.agent/scripts/sdlc-engine.mjs'
  );
}

export function isEngineOwnerRepo({ repoRoot = '.', baseSha = null } = {}) {
  if (baseSha === EMPTY_TREE_SHA) return false;
  if (baseSha) {
    const blobs = readBlobs([`${baseSha}:package.json`, `${baseSha}:bin/sealit.mjs`, `${baseSha}:.claude-plugin/plugin.json`], repoRoot);
    const parsed = parseJsonSafe(blobs.get(`${baseSha}:package.json`) ?? null);
    if (!parsed.ok) return false;
    const plugin = parseJsonSafe(blobs.get(`${baseSha}:.claude-plugin/plugin.json`) ?? null);
    const marker = blobs.get(`${baseSha}:bin/sealit.mjs`) !== null || (plugin.ok && (plugin.value.name === 'sealit' || plugin.value.name === 'agentic-sdlc'));
    return hasEngineOwnerManifest(parsed.value, marker);
  }
  const raw = (() => { try { return readFileSafe(resolveInsideRepo(repoRoot, 'package.json')); } catch { return null; } })();
  const parsed = parseJsonSafe(raw);
  if (!parsed.ok) return false;
  const pluginRaw = (() => { try { return readFileSafe(resolveInsideRepo(repoRoot, '.claude-plugin/plugin.json')); } catch { return null; } })();
  const plugin = parseJsonSafe(pluginRaw);
  const marker = fileExists(path.resolve(repoRoot, 'bin/sealit.mjs')) || (plugin.ok && (plugin.value.name === 'sealit' || plugin.value.name === 'agentic-sdlc'));
  return hasEngineOwnerManifest(parsed.value, marker);
}

export function loadEffectivePolicy({ repoRoot = '.', baseSha = null, headSha = null, changedPaths = null } = {}) {
  const hasBase = Boolean(baseSha && baseSha !== EMPTY_TREE_SHA);
  const specs = [
    ...(hasBase ? ['.agent/sealit-config.json', '.agent/sdlc-config.json', 'stryker.config.json'].map((f) => `${baseSha}:${f}`) : []),
    ...(headSha ? ['.agent/sealit-config.json', '.agent/sdlc-config.json', 'stryker.config.json'].map((f) => `${headSha}:${f}`) : [])
  ];
  const blobs = specs.length > 0 ? readBlobs(specs, repoRoot) : new Map();
  const safeReadWorktree = (f) => {
    try { return readFileSafe(resolveInsideRepo(repoRoot, f)); } catch { return null; }
  };
  const getBaseRaw = (f) => (hasBase ? blobs.get(`${baseSha}:${f}`) ?? null : null);
  const getHeadRaw = (f) => (headSha ? blobs.get(`${headSha}:${f}`) ?? null : safeReadWorktree(f));

  const baseCfgParsed = parseJsonSafe(getBaseRaw('.agent/sealit-config.json') ?? getBaseRaw('.agent/sdlc-config.json'));
  const headCfgParsed = parseJsonSafe(getHeadRaw('.agent/sealit-config.json') ?? getHeadRaw('.agent/sdlc-config.json'));
  const headCfgLabel = getHeadRaw('.agent/sealit-config.json') !== null || getHeadRaw('.agent/sdlc-config.json') === null
    ? '.agent/sealit-config.json'
    : '.agent/sdlc-config.json';
  const baseRootStryker = parseJsonSafe(getBaseRaw('stryker.config.json'));
  const headRootStryker = parseJsonSafe(getHeadRaw('stryker.config.json'));
  const validMods = (arr) =>
    Array.isArray(arr) ? arr.filter((m) => m && typeof m === 'object' && !Array.isArray(m) && typeof m.name === 'string' && Boolean(m.name.trim())) : [];

  if (!hasBase || !baseCfgParsed.present || !baseCfgParsed.ok) {
    const headCfg = headCfgParsed.ok ? migrateConfigObject(headCfgParsed.value).config : generateConfig(repoRoot);
    const bootMods = validMods(headCfg?.modules);
    const subDirs = [...new Set(bootMods.map((m) => normModDir(m.path)).filter((d) => d !== '.'))];
    const subBlobs = headSha && subDirs.length > 0 ? readBlobs(subDirs.map((d) => `${headSha}:${d}/stryker.config.json`), repoRoot) : new Map();
    const strykerByModule = {};
    for (const m of bootMods) {
      const dir = normModDir(m.path);
      const parsed = dir === '.' ? headRootStryker : parseJsonSafe(headSha ? subBlobs.get(`${headSha}:${dir}/stryker.config.json`) ?? null : safeReadWorktree(`${dir}/stryker.config.json`));
      strykerByModule[m.name] = parsed.ok ? structuredClone(parsed.value) : null;
    }
    return {
      config: headCfg,
      stryker: headRootStryker.ok ? structuredClone(headRootStryker.value) : {},
      strykerByModule,
      policySource: 'bootstrap',
      policyTriggers: [],
      pendingExemptions: []
    };
  }

  const triggerMap = new Map();
  const addTrigger = (file) => {
    if (!triggerMap.has(file)) triggerMap.set(file, { file, type: 'GATE_POLICY_DRIFT', scope: 'architectural' });
  };

  const baseCfg = migrateConfigObject(baseCfgParsed.value).config;
  let headCfg = baseCfg;
  if (!headCfgParsed.present || !headCfgParsed.ok) {
    addTrigger(headCfgLabel);
  } else {
    headCfg = migrateConfigObject(headCfgParsed.value).config;
  }

  const baseLevel = Number.isInteger(baseCfg.level) ? baseCfg.level : 3;
  const headLevel = Number.isInteger(headCfg.level) ? headCfg.level : 3;
  if (headLevel < baseLevel) addTrigger(headCfgLabel);

  const hasDev = hasBranch('develop', repoRoot);
  const baseBranching = baseCfg.branching || (hasDev ? 'gitflow' : 'trunk');
  const headBranching = headCfg.branching || (hasDev ? 'gitflow' : 'trunk');
  if (baseBranching === 'gitflow' && headBranching === 'trunk') addTrigger(headCfgLabel);

  const baseDocsReq = baseCfg.receipts?.requireForDocsOnly === true;
  const headDocsReq = headCfg.receipts?.requireForDocsOnly === true;
  if (baseDocsReq && !headDocsReq) addTrigger(headCfgLabel);

  const baseArchEn = baseCfg.archlens?.enabled !== false;
  const headArchEn = headCfg.archlens?.enabled !== false;
  const basePolPath = baseCfg.archlens?.policyPath || '.archlens/policy.json';
  const headPolPath = headCfg.archlens?.policyPath || '.archlens/policy.json';
  if (baseArchEn && (!headArchEn || headPolPath !== basePolPath)) addTrigger(headCfgLabel);

  const baseModList = validMods(baseCfg.modules);
  const headModList = validMods(headCfg.modules);
  if (!Array.isArray(headCfg.modules) || headModList.length !== headCfg.modules.length || headModList.length === 0) {
    addTrigger(headCfgLabel);
  }
  const baseByName = new Map(baseModList.map((m) => [m.name, m]));
  const headByName = new Map(headModList.map((m) => [m.name, m]));
  const mergeFloor = (bVal, hVal) => {
    const b = typeof bVal === 'number' ? bVal : null;
    const h = typeof hVal === 'number' ? hVal : null;
    if (b === null && h === null) return { value: null, loosened: false };
    if (b !== null && (h === null || h < b)) return { value: b, loosened: true };
    return { value: h, loosened: false };
  };

  const effModules = [];
  for (const hMod of headModList) {
    const bMod = baseByName.get(hMod.name);
    if (!bMod) {
      effModules.push(structuredClone(hMod));
      continue;
    }
    if (normModDir(hMod.path) !== normModDir(bMod.path)) addTrigger(headCfgLabel);
    for (const ck of CONFIG_SCHEMA_KEYS.commands) {
      if (stableJson(hMod.commands?.[ck] ?? null) !== stableJson(bMod.commands?.[ck] ?? null)) {
        addTrigger(headCfgLabel);
      }
    }
    const bActiveCov = bMod.commands?.coverage ? bMod.thresholds?.diffCoverage : null;
    const bActiveMut = bMod.commands?.mutation ? bMod.thresholds?.mutationScore : null;
    const covM = mergeFloor(bActiveCov, hMod.thresholds?.diffCoverage);
    const mutM = mergeFloor(bActiveMut, hMod.thresholds?.mutationScore);
    if (covM.loosened || mutM.loosened) addTrigger(headCfgLabel);
    effModules.push({
      ...structuredClone(hMod),
      path: bMod.path,
      thresholds: { diffCoverage: covM.value, mutationScore: mutM.value }
    });
  }
  for (const bMod of baseModList) {
    if (!headByName.has(bMod.name)) {
      addTrigger(headCfgLabel);
      effModules.push(structuredClone(bMod));
    }
  }

  const exKey = (ex) => `${String(ex?.file || '').replace(/\\/g, '/').replace(/^\.\//, '')}::${String(ex?.id || '').trim()}`;
  const baseEx = Array.isArray(baseCfg.exemptions) ? baseCfg.exemptions : [];
  const baseExSet = new Set(baseEx.map(exKey));
  const pendingExemptions = (Array.isArray(headCfg.exemptions) ? headCfg.exemptions : []).filter(
    (ex) => ex && typeof ex === 'object' && !baseExSet.has(exKey(ex))
  );

  const subDirs = [...new Set([...baseModList, ...headModList].map((m) => normModDir(m.path)).filter((d) => d !== '.'))];
  const subSpecs = [
    ...subDirs.map((d) => `${baseSha}:${d}/stryker.config.json`),
    ...(headSha ? subDirs.map((d) => `${headSha}:${d}/stryker.config.json`) : [])
  ];
  const subBlobs = subSpecs.length > 0 ? readBlobs(subSpecs, repoRoot) : new Map();
  const strykerByDir = new Map([['.', mergeStrykerPolicy(baseRootStryker, headRootStryker, 'stryker.config.json', addTrigger)]]);
  for (const dir of subDirs) {
    const rel = `${dir}/stryker.config.json`;
    const bSub = parseJsonSafe(subBlobs.get(`${baseSha}:${rel}`) ?? null);
    const hSub = parseJsonSafe(headSha ? subBlobs.get(`${headSha}:${rel}`) ?? null : safeReadWorktree(rel));
    strykerByDir.set(dir, mergeStrykerPolicy(bSub, hSub, rel, addTrigger));
  }
  const strykerByModule = {};
  for (const mod of effModules) {
    strykerByModule[mod.name] = strykerByDir.get(normModDir(mod.path)) ?? null;
  }

  const diffPaths = Array.isArray(changedPaths)
    ? changedPaths
    : readChangeSet({ baseSha, headSha, source: headSha ? 'commit' : 'worktree', repoRoot }).paths;
  const isOwner = isEngineOwnerRepo({ repoRoot, baseSha });
  const WORKFLOW_GOV_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
  for (const p of diffPaths) {
    const normP = String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (normP.toLowerCase() === '.agent/allowed_signers' || WORKFLOW_GOV_RE.test(normP) || (!isOwner && isVendoredEnginePath(normP))) addTrigger(normP);
  }

  // Flag GATE_POLICY_DRIFT when any package.json script (or pre/post lifecycle hook / transitive sub-script) invoked by gate commands is mutated
  const PM_NAMES = new Set(['npm', 'pnpm', 'yarn', 'bun']);
  const PM_NON_SCRIPT_SUBS = new Set(['install', 'ci', 'i', 'add', 'remove', 'exec', 'dlx', 'x', 'create', 'init', 'publish', 'pack', 'audit', 'config', 'version', 'cache', 'why', 'list', 'ls']);
  const PM_VALUE_FLAGS = new Set(['--prefix', '-C', '--dir', '--cwd', '--filter', '-F', '--workspace', '-w', '--loglevel', '--userconfig', '--cache', '--registry', '--config', '--env-file']);
  const skipPmFlags = (tokens, start) => {
    let j = start;
    while (j < tokens.length && tokens[j].startsWith('-')) {
      const fl = tokens[j];
      if (fl === '--') { j++; break; }
      j += PM_VALUE_FLAGS.has(fl) && !fl.includes('=') ? 2 : 1;
    }
    return j;
  };
  const extractPmScripts = (tokens) => {
    const found = new Set();
    for (let i = 0; i < tokens.length; i++) {
      const pm = path.posix.basename(String(tokens[i] || '').replace(/\\/g, '/')).toLowerCase().replace(/\.(?:cmd|exe)$/i, '');
      if (!PM_NAMES.has(pm)) continue;
      const j = skipPmFlags(tokens, i + 1);
      const sub = tokens[j];
      if (!sub) continue;
      if ((sub === 'test' || sub === 't' || sub === 'tst') && pm !== 'bun') found.add('test');
      else if (sub === 'run' || sub === 'run-script') {
        const k = skipPmFlags(tokens, j + 1);
        if (tokens[k]) found.add(tokens[k]);
      } else if ((pm === 'yarn' || pm === 'pnpm') && !PM_NON_SCRIPT_SUBS.has(sub)) {
        found.add(sub);
      }
    }
    return found;
  };
  const refsByPkg = new Map();
  for (const mod of [...baseModList, ...headModList]) {
    const dir = normModDir(mod.path);
    const pkgRel = dir === '.' ? 'package.json' : `${dir}/package.json`;
    for (const ck of COMMAND_KEYS) {
      const cmdSpec = mod.commands?.[ck];
      if (!cmdSpec) continue;
      let parsedCmd;
      try { parsedCmd = parseCommandArgv(cmdSpec); } catch { continue; }
      const sNames = extractPmScripts([parsedCmd.file, ...parsedCmd.args]);
      if (sNames.size > 0) {
        if (!refsByPkg.has(pkgRel)) refsByPkg.set(pkgRel, new Set());
        for (const s of sNames) refsByPkg.get(pkgRel).add(s);
      }
    }
  }
  const allModPkgs = new Set(['package.json', ...[...baseModList, ...headModList].map((m) => { const d = normModDir(m.path); return d === '.' ? 'package.json' : `${d}/package.json`; })]);
  const changedSet = new Set(diffPaths.map((p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '')));
  const checkPkgs = [...new Set([...refsByPkg.keys(), ...allModPkgs])].filter((p) => changedSet.has(p));
  if (checkPkgs.length > 0) {
    const pkgBlobs = readBlobs(
      [...checkPkgs.map((p) => `${baseSha}:${p}`), ...(headSha ? checkPkgs.map((p) => `${headSha}:${p}`) : [])],
      repoRoot
    );
    for (const pkgRel of checkPkgs) {
      const bPkg = parseJsonSafe(pkgBlobs.get(`${baseSha}:${pkgRel}`) ?? null);
      const hPkg = parseJsonSafe(headSha ? pkgBlobs.get(`${headSha}:${pkgRel}`) ?? null : safeReadWorktree(pkgRel));
      if (!bPkg.ok || !hPkg.ok) { addTrigger(pkgRel); continue; }
      const watched = new Set();
      const queue = ['preinstall', 'install', 'postinstall', 'prepare', ...(refsByPkg.get(pkgRel) || [])];
      while (queue.length > 0) {
        const s = queue.shift();
        if (watched.has(s)) continue;
        watched.add(s);
        if (!/^(?:pre|post)/.test(s)) {
          queue.push(`pre${s}`, `post${s}`);
        }
        for (const body of [bPkg.value.scripts?.[s], hPkg.value.scripts?.[s]]) {
          if (typeof body !== 'string') continue;
          for (const seg of body.split(/&&|\|\||[;\r\n|]+/)) {
            const segTokens = (seg.match(/(?:"[^"]*"|'[^']*'|[^\s"']+)+/g) || []).map((t) => t.replace(/^(['"])(.*)\1$/, '$2'));
            for (const sub of extractPmScripts(segTokens)) {
              if (!watched.has(sub)) queue.push(sub);
            }
          }
        }
      }
      for (const sName of watched) {
        if ((bPkg.value.scripts?.[sName] ?? null) !== (hPkg.value.scripts?.[sName] ?? null)) {
          addTrigger(pkgRel);
          break;
        }
      }
    }
  }

  return {
    config: {
      ...structuredClone(headCfg),
      level: Math.max(baseLevel, headLevel),
      branching: baseBranching === 'gitflow' ? 'gitflow' : headBranching,
      receipts: {
        ...(headCfg.receipts || {}),
        requireForDocsOnly: Boolean(baseDocsReq || headDocsReq)
      },
      archlens: { enabled: Boolean(baseArchEn || headArchEn), policyPath: baseArchEn ? basePolPath : headPolPath },
      modules: effModules,
      exemptions: structuredClone(baseEx)
    },
    stryker: strykerByDir.get('.') ?? {},
    strykerByModule,
    policySource: 'base+head',
    policyTriggers: [...triggerMap.values()],
    pendingExemptions
  };
}
