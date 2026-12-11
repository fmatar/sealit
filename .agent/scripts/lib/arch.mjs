import fs from 'node:fs';
import path from 'node:path';
import { fileExists, listTree, readBlobs, readFileSafe, resolveInsideRepo } from './git.mjs';

const SOURCE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.mjs', '.cjs', '.js'];

export function patternMatchesPath(pattern, relPath) {
  const normPat = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const normRel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (normPat === normRel) return true;
  if (!normPat.includes('*')) {
    return normRel.startsWith(normPat.endsWith('/') ? normPat : `${normPat}/`);
  }
  const regexStr =
    '^' +
    normPat
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*{2,}/g, '__GLOBSTAR__')
      .replace(/\*/g, '[^/]*')
      .replace(/__GLOBSTAR__/g, '.*') +
    '$';
  return new RegExp(regexStr).test(normRel);
}

function stripJsComments(source) {
  const s = String(source || '');
  let out = '';
  let i = 0;
  let mode = 'code';
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (mode === 'code') {
      if (ch === '/' && next === '/') {
        mode = 'line';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        mode = 'block';
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        mode = ch;
      }
      out += ch;
      i++;
    } else if (mode === 'line') {
      if (ch === '\n') {
        mode = 'code';
        out += '\n';
      }
      i++;
    } else if (mode === 'block') {
      if (ch === '*' && next === '/') {
        mode = 'code';
        out += ' ';
        i += 2;
        continue;
      }
      if (ch === '\n') out += '\n';
      i++;
    } else {
      if (ch === '\\') {
        out += ch + (next || '');
        i += 2;
        continue;
      }
      if (ch === mode) mode = 'code';
      out += ch;
      i++;
    }
  }
  return out;
}

function extractRelativeSpecifiers(source) {
  const cleaned = stripJsComments(source);
  const specs = new Set();
  const patterns = [
    /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.\.?\/[^'"]+)['"]/g,
    /\b(?:import|require)\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g
  ];
  for (const re of patterns) {
    for (const m of cleaned.matchAll(re)) {
      if (m[1]) specs.add(m[1]);
    }
  }
  return [...specs];
}

function resolveImportTarget(fromAbs, specifier, repoRoot) {
  const baseTarget = path.resolve(path.dirname(fromAbs), specifier);
  const candidates = [baseTarget];
  if (/\.[cm]?js$/i.test(baseTarget)) {
    const stem = baseTarget.replace(/\.[cm]?js$/i, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  } else if (!path.extname(baseTarget)) {
    for (const ext of SOURCE_EXTS) candidates.push(`${baseTarget}${ext}`);
    for (const ext of SOURCE_EXTS) candidates.push(path.join(baseTarget, `index${ext}`));
  }
  for (const cand of candidates) {
    if (fileExists(cand) && fs.statSync(cand).isFile()) {
      return path.relative(repoRoot, cand).replace(/\\/g, '/');
    }
  }
  return null;
}

function resolveImportTargetInSet(fromRel, specifier, knownSet) {
  const baseTarget = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), specifier));
  const candidates = [baseTarget];
  if (/\.[cm]?js$/i.test(baseTarget)) {
    const stem = baseTarget.replace(/\.[cm]?js$/i, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  } else if (!path.posix.extname(baseTarget)) {
    for (const ext of SOURCE_EXTS) candidates.push(`${baseTarget}${ext}`);
    for (const ext of SOURCE_EXTS) candidates.push(`${baseTarget}/index${ext}`);
  }
  return candidates.find((c) => knownSet.has(c)) || null;
}

export function checkArchRings({ repoRoot = '.', policyPath = '.archlens/policy.json', sha = null } = {}) {
  const absRoot = path.resolve(repoRoot);
  const normPolicyRel = String(policyPath || '.archlens/policy.json').replace(/\\/g, '/').replace(/^\.\//, '');
  const policyRaw = sha
    ? readBlobs([`${sha}:${normPolicyRel}`], absRoot).get(`${sha}:${normPolicyRel}`)
    : (() => {
        const absPolicy = resolveInsideRepo(absRoot, policyPath);
        return fileExists(absPolicy) ? fs.readFileSync(absPolicy, 'utf8') : null;
      })();
  if (policyRaw === null || policyRaw === undefined) {
    if (sha && listTree(sha, normPolicyRel, absRoot).length > 0) {
      return { passed: false, violations: [{ type: 'POLICY_PARSE_ERROR', message: `${policyPath} is not a regular JSON blob.` }], message: `Invalid ${policyPath}: not a regular file.` };
    }
    return { passed: true, violations: [], message: 'No .archlens/policy.json configured; skipping ring check.' };
  }

  let policy;
  try {
    policy = JSON.parse(policyRaw);
  } catch (err) {
    return {
      passed: false,
      violations: [{ type: 'POLICY_PARSE_ERROR', message: err.message }],
      message: `Invalid JSON in ${policyPath}: ${err.message}`
    };
  }

  const levels = Array.isArray(policy.levels) ? policy.levels : [];
  const order = Array.isArray(policy.order) ? policy.order : levels.map((_, i) => `ring-${i}`);
  const omitSet = new Set(Array.isArray(policy.omit) ? policy.omit : ['node_modules', '.git', 'coverage', 'reports']);
  const srcRel = String(policy.src || '.').replace(/\\/g, '/').replace(/^\.\//, '');
  const isOmitted = (rel) =>
    rel.split('/').some((seg) => omitSet.has(seg)) || [...omitSet].some((o) => rel === o || rel.startsWith(`${o}/`));

  const sourceFiles = [];
  let sourceBlobs = null;
  if (sha) {
    const allTree = listTree(sha, srcRel === '.' ? '' : srcRel, absRoot);
    if (srcRel !== '.' && allTree.length === 0) {
      return { passed: true, violations: [], message: `Source root '${srcRel}' not present.` };
    }
    for (const rel of allTree) {
      if (!isOmitted(rel) && SOURCE_EXTS.includes(path.posix.extname(rel).toLowerCase())) sourceFiles.push(rel);
    }
    sourceBlobs = readBlobs(sourceFiles.map((f) => `${sha}:${f}`), absRoot);
  } else {
    const absSrc = resolveInsideRepo(absRoot, srcRel);
    if (!fileExists(absSrc)) {
      return { passed: true, violations: [], message: `Source root '${srcRel}' not present.` };
    }
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (omitSet.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        const rel = path.relative(absRoot, full).replace(/\\/g, '/');
        if (isOmitted(rel)) continue;
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && SOURCE_EXTS.includes(path.extname(entry.name).toLowerCase())) sourceFiles.push(rel);
      }
    };
    walk(absSrc);
    sourceFiles.sort();
  }

  const resolveRing = (relFile) => {
    for (let i = 0; i < levels.length; i++) {
      const patterns = Array.isArray(levels[i]) ? levels[i] : [];
      if (patterns.some((pat) => patternMatchesPath(pat, relFile))) return i;
    }
    return -1;
  };

  const knownSourceSet = new Set(sourceFiles);
  const violations = [];
  const graph = new Map();
  const ringByFile = new Map();

  for (const rel of sourceFiles) {
    const ring = resolveRing(rel);
    ringByFile.set(rel, ring);
    if (ring === -1 && levels.length > 0) {
      violations.push({
        type: 'UNMAPPED_MODULE',
        fromFile: rel,
        message: `Module '${rel}' is not assigned to any ring in ${policyPath}.`
      });
    }
    const raw = sha ? sourceBlobs.get(`${sha}:${rel}`) || '' : readFileSafe(path.join(absRoot, rel)) || '';
    const edges = [];
    for (const spec of extractRelativeSpecifiers(raw)) {
      const targetRel = sha
        ? resolveImportTargetInSet(rel, spec, knownSourceSet)
        : resolveImportTarget(path.join(absRoot, rel), spec, absRoot);
      if (targetRel) edges.push(targetRel);
    }
    graph.set(rel, edges);
  }

  for (const [fromFile, targets] of graph.entries()) {
    const fromRing = ringByFile.get(fromFile) ?? -1;
    if (fromRing === -1) continue;
    for (const toFile of targets) {
      const toRing = ringByFile.get(toFile) ?? resolveRing(toFile);
      if (toRing !== -1 && fromRing < toRing) {
        violations.push({
          type: 'LAYER_VIOLATION',
          fromFile,
          toFile,
          fromRing: order[fromRing] || `ring-${fromRing}`,
          toRing: order[toRing] || `ring-${toRing}`,
          message: `Layer inversion: inner ring '${order[fromRing] || fromRing}' (${fromFile}) imports outer ring '${order[toRing] || toRing}' (${toFile}).`
        });
      }
    }
  }

  const state = new Map();
  const stack = [];
  const seenCycles = new Set();

  const dfs = (node) => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) || []) {
      const st = state.get(next) || 0;
      if (st === 0) {
        dfs(next);
      } else if (st === 1) {
        const idx = stack.indexOf(next);
        const cycle = [...stack.slice(idx), next];
        const sig = [...cycle.slice(0, -1)].sort().join('->');
        if (!seenCycles.has(sig)) {
          seenCycles.add(sig);
          violations.push({
            type: 'CYCLE_VIOLATION',
            fromFile: node,
            toFile: next,
            cycle,
            message: `Circular dependency detected: ${cycle.join(' -> ')}`
          });
        }
      }
    }
    stack.pop();
    state.set(node, 2);
  };

  for (const file of sourceFiles) {
    if (!state.get(file)) dfs(file);
  }

  return {
    passed: violations.length === 0,
    filesChecked: sourceFiles.length,
    violations,
    message:
      violations.length === 0
        ? `Concentric Clean Architecture verified (${sourceFiles.length} modules, 0 ring or cycle violations).`
        : `${violations.length} architectural violation(s) detected in ${policyPath}.`
  };
}
