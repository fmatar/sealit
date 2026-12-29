import fs from 'node:fs';
import path from 'node:path';
import { fileExists, listTree, readBlobs, readFileSafe, resolveInsideRepo } from './git.mjs';
import { globSegmentToRegex } from './io.mjs';

const SOURCE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.mjs', '.cjs', '.js', '.jsx'];
const SOURCE_EXT_SET = new Set(SOURCE_EXTS);

export function patternMatchesPath(pattern, relPath) {
  const normPat = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const normRel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (normPat === normRel) return true;
  if (!normPat.includes('*') && !normPat.includes('?')) {
    return normRel.startsWith(normPat.endsWith('/') ? normPat : `${normPat}/`);
  }
  return new RegExp(`^${globSegmentToRegex(normPat)}$`).test(normRel);
}

const REGEX_PRECEDING_KEYWORDS = new Set(['return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'yield', 'await', 'else', 'do', 'default']);
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

function decodeJsEscape(s, idx) {
  const esc = s[idx];
  if (!esc) return { ch: '', next: idx };
  if (esc === 'u') {
    if (s[idx + 1] === '{') {
      const end = s.indexOf('}', idx + 2);
      if (end !== -1) {
        const cp = parseInt(s.slice(idx + 2, end), 16);
        if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) return { ch: String.fromCodePoint(cp), next: end + 1 };
      }
    } else if (/^[0-9a-fA-F]{4}$/.test(s.slice(idx + 1, idx + 5))) {
      return { ch: String.fromCharCode(parseInt(s.slice(idx + 1, idx + 5), 16)), next: idx + 5 };
    }
  } else if (esc === 'x' && /^[0-9a-fA-F]{2}$/.test(s.slice(idx + 1, idx + 3))) {
    return { ch: String.fromCharCode(parseInt(s.slice(idx + 1, idx + 3), 16)), next: idx + 3 };
  }
  const map = { n: '\n', r: '\r', t: '\t', '\\': '\\', "'": "'", '"': '"' };
  return { ch: map[esc] ?? esc, next: idx + 1 };
}

function tokenizeJsForImports(source, isJsx = false) {
  const s = String(source || '');
  const tokens = [];
  const tplBraceStack = [];
  const parenStack = [];
  let i = 0;
  const canStartRegex = () => {
    if (tokens.length === 0) return true;
    const prev = tokens[tokens.length - 1];
    if (prev.type === 'tpl_open') return true;
    if (prev.type === 'id') return REGEX_PRECEDING_KEYWORDS.has(prev.value);
    if (prev.type === 'punct') return prev.value === ')' ? Boolean(prev.afterControl) : !']}'.includes(prev.value);
    return false;
  };
  const scanTemplateChunk = (isStart) => {
    let val = '';
    while (i < s.length) {
      if (s[i] === '\\') {
        const dec = decodeJsEscape(s, i + 1);
        val += dec.ch;
        i = dec.next;
        continue;
      }
      if (s[i] === '$' && s[i + 1] === '{') {
        i += 2;
        tplBraceStack.push(0);
        tokens.push({ type: 'tpl_open', value: val });
        return;
      }
      if (s[i] === '`') {
        i++;
        tokens.push({ type: isStart ? 'str' : 'tpl', value: val });
        return;
      }
      val += s[i++];
    }
    tokens.push({ type: isStart ? 'str' : 'tpl', value: val });
  };
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '/' && next === '/') {
      const nl = s.indexOf('\n', i + 2);
      i = nl === -1 ? s.length : nl + 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = s.indexOf('*/', i + 2);
      i = end === -1 ? s.length : end + 2;
      continue;
    }
    if (isJsx && ch === '<' && next === '/') {
      const end = s.indexOf('>', i + 2);
      i = end === -1 ? s.length : end + 1;
      tokens.push({ type: 'jsx_close', value: '' });
      continue;
    }
    if (ch === '/' && canStartRegex()) {
      i++;
      let inClass = false;
      while (i < s.length) {
        if (s[i] === '\\') { i += 2; continue; }
        if (s[i] === '[') inClass = true;
        else if (s[i] === ']') inClass = false;
        else if (s[i] === '/' && !inClass) { i++; break; }
        else if (s[i] === '\n') break;
        i++;
      }
      while (i < s.length && /[a-z]/i.test(s[i])) i++;
      tokens.push({ type: 'regex', value: '' });
      continue;
    }
    if (ch === '`') { i++; scanTemplateChunk(true); continue; }
    if (ch === "'" || ch === '"') {
      const prevTok = tokens[tokens.length - 1];
      const isJsKeywordBeforeStr = prevTok?.type === 'id' && (prevTok.value === 'from' || prevTok.value === 'import' || REGEX_PRECEDING_KEYWORDS.has(prevTok.value));
      if (isJsx && ch === "'" && i > 0 && /[A-Za-z0-9]/.test(s[i - 1]) && !isJsKeywordBeforeStr) { i++; continue; }
      const quote = ch;
      let val = '';
      i++;
      while (i < s.length) {
        if (s[i] === '\n' || s[i] === '\r') break;
        if (s[i] === '\\') {
          if (s[i + 1] === '\n') { i += 2; continue; }
          if (s[i + 1] === '\r' && s[i + 2] === '\n') { i += 3; continue; }
          const dec = decodeJsEscape(s, i + 1);
          val += dec.ch;
          i = dec.next;
          continue;
        }
        if (s[i] === quote) { i++; break; }
        val += s[i++];
      }
      tokens.push({ type: 'str', value: val });
      continue;
    }
    if (ch === '{' && tplBraceStack.length > 0) {
      tplBraceStack[tplBraceStack.length - 1]++;
      tokens.push({ type: 'punct', value: ch });
      i++;
      continue;
    }
    if (ch === '}' && tplBraceStack.length > 0) {
      if (tplBraceStack[tplBraceStack.length - 1] === 0) {
        tplBraceStack.pop();
        i++;
        scanTemplateChunk(false);
        continue;
      }
      tplBraceStack[tplBraceStack.length - 1]--;
      tokens.push({ type: 'punct', value: ch });
      i++;
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      tokens.push({ type: 'update', value: ch + next });
      i += 2;
      continue;
    }
    if (ch === '(') {
      const prev = tokens[tokens.length - 1];
      parenStack.push(Boolean(prev && prev.type === 'id' && CONTROL_PAREN_KEYWORDS.has(prev.value)));
      tokens.push({ type: 'punct', value: ch });
      i++;
      continue;
    }
    if (ch === ')') {
      const afterControl = parenStack.length > 0 ? parenStack.pop() : false;
      tokens.push({ type: 'punct', value: ch, afterControl });
      i++;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && next && /[0-9]/.test(next))) {
      let j = i + 1;
      while (j < s.length && /[0-9A-Za-z_.]/.test(s[j])) {
        if ((s[j] === 'e' || s[j] === 'E') && (s[j + 1] === '+' || s[j + 1] === '-')) j += 2;
        else j++;
      }
      tokens.push({ type: 'num', value: s.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < s.length && /[A-Za-z0-9_$]/.test(s[j])) j++;
      tokens.push({ type: 'id', value: s.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ type: 'punct', value: ch });
    i++;
  }
  return tokens;
}

function isRelativeSpec(spec) {
  return spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../');
}

function isIgnorableExternalScheme(spec) {
  return !spec || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(spec);
}

function extractImportSpecifiers(source, isJsx = false) {
  const tokens = tokenizeJsForImports(source, isJsx);
  const specs = new Set();
  const isMemberAccess = (idx) => idx > 0 && tokens[idx - 1].type === 'punct' && tokens[idx - 1].value === '.';
  const addSpec = (val) => {
    if (typeof val === 'string' && !isIgnorableExternalScheme(val)) specs.add(val);
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'id' || isMemberAccess(i)) continue;
    if (t.value === 'import' || t.value === 'require') {
      if (tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '(') {
        if (tokens[i + 2]?.type === 'str' && tokens[i + 3]?.type === 'punct' && (tokens[i + 3].value === ')' || tokens[i + 3].value === ',')) {
          addSpec(tokens[i + 2].value);
        }
        continue;
      }
    }
    if (t.value === 'import' || t.value === 'export') {
      if (t.value === 'import' && tokens[i + 1]?.type === 'str') {
        addSpec(tokens[i + 1].value);
        continue;
      }
      let braceDepth = 0;
      for (let j = i + 1; j < tokens.length; j++) {
        const tj = tokens[j];
        if (tj.type === 'punct' && tj.value === '{') braceDepth++;
        else if (tj.type === 'punct' && tj.value === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (tj.type === 'punct' && tj.value === ';' && braceDepth === 0) break;
        else if (tj.type === 'id' && tj.value === 'from' && braceDepth === 0) {
          if (tokens[j + 1]?.type === 'str') addSpec(tokens[j + 1].value);
          break;
        } else if (tj.type === 'id' && braceDepth === 0 && ['function', 'class', 'const', 'let', 'var', 'default', 'interface', 'enum'].includes(tj.value)) {
          const prevTok = tokens[j - 1];
          if (!(prevTok?.type === 'id' && prevTok.value === 'as')) break;
        }
      }
    }
  }
  return [...specs];
}

function parseJsoncObject(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let noComments = '';
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"') {
      noComments += ch;
      i++;
      while (i < raw.length) {
        const sc = raw[i];
        noComments += sc;
        i++;
        if (sc === '\\' && i < raw.length) {
          noComments += raw[i++];
        } else if (sc === '"') {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && raw[i + 1] === '/') {
      const nl = raw.indexOf('\n', i + 2);
      i = nl === -1 ? raw.length : nl;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      const end = raw.indexOf('*/', i + 2);
      i = end === -1 ? raw.length : end + 2;
      continue;
    }
    noComments += ch;
    i++;
  }
  let cleaned = '';
  for (let k = 0; k < noComments.length; k++) {
    const ch = noComments[k];
    if (ch === '"') {
      cleaned += ch;
      k++;
      while (k < noComments.length) {
        const sc = noComments[k];
        cleaned += sc;
        if (sc === '\\' && k + 1 < noComments.length) {
          cleaned += noComments[++k];
        } else if (sc === '"') {
          break;
        }
        k++;
      }
      continue;
    }
    if (ch === ',') {
      let m = k + 1;
      while (m < noComments.length && /\s/.test(noComments[m])) m++;
      if (noComments[m] === '}' || noComments[m] === ']') continue;
    }
    cleaned += ch;
  }
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeRepoRelDir(dir) {
  const norm = path.posix.normalize(String(dir || '.').replace(/\\/g, '/')).replace(/^\.\//, '').replace(/\/+$/, '');
  return !norm || norm === '.' ? '.' : norm;
}

function joinRepoRel(baseDir, subPath) {
  const sub = String(subPath || '').replace(/\\/g, '/');
  const joined = !baseDir || baseDir === '.' ? path.posix.normalize(sub) : path.posix.normalize(path.posix.join(baseDir, sub));
  return joined.replace(/^\.\//, '');
}

function loadCompilerAliasConfig({ absRoot, srcRel, sha, allRepoFilesSet }) {
  const readCfgRaw = (rel) => {
    const norm = joinRepoRel('.', rel);
    if (!norm || norm === '..' || norm.startsWith('../')) return null;
    if (sha) {
      if (!allRepoFilesSet?.has(norm)) return null;
      return readBlobs([`${sha}:${norm}`], absRoot).get(`${sha}:${norm}`) ?? null;
    }
    try {
      const abs = resolveInsideRepo(absRoot, norm);
      return fileExists(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs, 'utf8') : null;
    } catch {
      return null;
    }
  };

  const candidates = [
    'tsconfig.json',
    'jsconfig.json',
    ...(srcRel && srcRel !== '.' ? [`${srcRel}/tsconfig.json`, `${srcRel}/jsconfig.json`] : [])
  ];
  const entryRel = candidates.find((c) => readCfgRaw(c) !== null);
  if (!entryRel) return null;

  const chain = [];
  const visited = new Set();
  let curRel = joinRepoRel('.', entryRel);
  for (let depth = 0; depth < 5 && curRel && !visited.has(curRel); depth++) {
    visited.add(curRel);
    const parsed = parseJsoncObject(readCfgRaw(curRel));
    if (!parsed) break;
    const cfgDir = normalizeRepoRelDir(path.posix.dirname(curRel));
    chain.unshift({ cfgDir, compilerOptions: parsed.compilerOptions && typeof parsed.compilerOptions === 'object' ? parsed.compilerOptions : {} });
    const ext = typeof parsed.extends === 'string' ? parsed.extends.trim() : '';
    if (!ext || (!ext.startsWith('.') && !ext.startsWith('/'))) break;
    const rawParent = ext.startsWith('/') ? joinRepoRel('.', ext.slice(1)) : joinRepoRel(cfgDir, ext);
    curRel = readCfgRaw(rawParent) !== null ? rawParent : readCfgRaw(`${rawParent}.json`) !== null ? `${rawParent}.json` : null;
  }

  let baseUrlDir = null;
  let mergedPaths = null;
  let pathsDeclDir = '.';
  for (const item of chain) {
    const co = item.compilerOptions;
    if (typeof co.baseUrl === 'string' && co.baseUrl.trim()) {
      baseUrlDir = normalizeRepoRelDir(joinRepoRel(item.cfgDir, co.baseUrl.trim()));
    }
    if (co.paths && typeof co.paths === 'object' && !Array.isArray(co.paths)) {
      mergedPaths = { ...(mergedPaths || {}), ...co.paths };
      pathsDeclDir = item.cfgDir;
    }
  }

  const effectivePathsBase = baseUrlDir !== null ? baseUrlDir : pathsDeclDir;
  const rules = [];
  if (mergedPaths) {
    for (const [pattern, rawTargets] of Object.entries(mergedPaths)) {
      if (!Array.isArray(rawTargets)) continue;
      const targets = rawTargets.filter((t) => typeof t === 'string' && t.trim());
      if (targets.length === 0) continue;
      const stars = (pattern.match(/\*/g) || []).length;
      if (stars > 1) continue;
      if (stars === 0) {
        rules.push({ pattern, hasStar: false, prefix: pattern, suffix: '', targets, baseDir: effectivePathsBase });
      } else {
        const starIdx = pattern.indexOf('*');
        rules.push({
          pattern,
          hasStar: true,
          prefix: pattern.slice(0, starIdx),
          suffix: pattern.slice(starIdx + 1),
          targets,
          baseDir: effectivePathsBase
        });
      }
    }
    rules.sort((a, b) => (a.hasStar !== b.hasStar ? (a.hasStar ? 1 : -1) : b.prefix.length - a.prefix.length));
  }

  if (baseUrlDir === null && rules.length === 0) return null;
  return { baseUrlDir, rules };
}

function expandSpecifierTargets(fromRel, specifier, aliasCfg) {
  const cleanSpec = stripImportSuffix(specifier);
  if (!cleanSpec || isIgnorableExternalScheme(cleanSpec)) return [];
  if (isRelativeSpec(cleanSpec)) {
    const rel = joinRepoRel(normalizeRepoRelDir(path.posix.dirname(fromRel)), cleanSpec);
    return rel && rel !== '..' && !rel.startsWith('../') ? [rel] : [];
  }
  if (!aliasCfg) return [];
  const out = [];
  for (const rule of aliasCfg.rules) {
    if (!rule.hasStar) {
      if (cleanSpec === rule.pattern) {
        for (const t of rule.targets) out.push(joinRepoRel(rule.baseDir, t));
        break;
      }
    } else if (
      cleanSpec.startsWith(rule.prefix) &&
      cleanSpec.endsWith(rule.suffix) &&
      cleanSpec.length >= rule.prefix.length + rule.suffix.length
    ) {
      const star = cleanSpec.slice(rule.prefix.length, cleanSpec.length - rule.suffix.length);
      for (const t of rule.targets) out.push(joinRepoRel(rule.baseDir, t.replace('*', () => star)));
      break;
    }
  }
  if (out.length === 0 && aliasCfg.baseUrlDir !== null) {
    out.push(joinRepoRel(aliasCfg.baseUrlDir, cleanSpec));
  }
  return out.filter((p) => p && p !== '..' && !p.startsWith('../'));
}

function buildImportCandidates(baseTarget, joinIndex) {
  const candidates = [baseTarget];
  const ext = path.posix.extname(baseTarget).toLowerCase();
  if (/\.[cm]?js$/i.test(baseTarget)) {
    const stem = baseTarget.replace(/\.[cm]?js$/i, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  }
  if (!SOURCE_EXT_SET.has(ext)) {
    for (const sExt of SOURCE_EXTS) candidates.push(`${baseTarget}${sExt}`);
    for (const sExt of SOURCE_EXTS) candidates.push(joinIndex(baseTarget, `index${sExt}`));
  }
  return candidates;
}

function stripImportSuffix(specifier) {
  return String(specifier || '').split(/[?#]/)[0];
}

function resolveImportTargetDisk(fromRel, specifier, repoRoot, aliasCfg, isOmitted) {
  for (const baseRel of expandSpecifierTargets(fromRel, specifier, aliasCfg)) {
    let baseTarget;
    try {
      baseTarget = resolveInsideRepo(repoRoot, baseRel);
    } catch {
      continue;
    }
    const candidates = buildImportCandidates(baseTarget, (d, f) => path.join(d, f));
    for (const cand of candidates) {
      if (fileExists(cand) && fs.statSync(cand).isFile()) {
        const rel = path.relative(repoRoot, cand).replace(/\\/g, '/');
        if (!isOmitted(rel)) return rel;
      }
    }
  }
  return null;
}

function resolveImportTargetInSet(fromRel, specifier, knownSet, aliasCfg, isOmitted) {
  for (const baseRel of expandSpecifierTargets(fromRel, specifier, aliasCfg)) {
    const candidates = buildImportCandidates(baseRel, (d, f) => (d === '.' ? f : `${d}/${f}`));
    const hit = candidates.find((c) => knownSet.has(c) && !isOmitted(c));
    if (hit) return hit;
  }
  return null;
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
  let allRepoFilesSet = null;
  if (sha) {
    const fullRepoTree = listTree(sha, '', absRoot);
    allRepoFilesSet = new Set(fullRepoTree);
    const allTree = srcRel === '.' ? fullRepoTree : fullRepoTree.filter((p) => p === srcRel || p.startsWith(`${srcRel}/`));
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

  if (sourceFiles.length === 0) {
    return {
      passed: true,
      skipped: true,
      filesChecked: 0,
      violations: [],
      message: 'Concentric ring check skipped (no JS/TS sources).'
    };
  }

  const aliasCfg = loadCompilerAliasConfig({ absRoot, srcRel, sha, allRepoFilesSet });

  const resolveRing = (relFile) => {
    for (let i = 0; i < levels.length; i++) {
      const patterns = Array.isArray(levels[i]) ? levels[i] : [];
      if (patterns.some((pat) => patternMatchesPath(pat, relFile))) return i;
    }
    return -1;
  };

  const knownSourceSet = allRepoFilesSet || new Set(sourceFiles);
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
    for (const spec of extractImportSpecifiers(raw, /\.[jt]sx$/i.test(rel))) {
      const targetRel = sha
        ? resolveImportTargetInSet(rel, spec, knownSourceSet, aliasCfg, isOmitted)
        : resolveImportTargetDisk(rel, spec, absRoot, aliasCfg, isOmitted);
      if (targetRel && targetRel !== rel) edges.push(targetRel);
      else if (targetRel === rel) edges.push(targetRel);
    }
    graph.set(rel, [...new Set(edges)]);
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
