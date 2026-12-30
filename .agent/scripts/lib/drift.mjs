import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ADR_PATH_RE, EMPTY_TREE_SHA, computeAlignmentHashes, fileExists, gitExec, gitOutput, listTree,
  normalizeCanonicalAdrId, normalizeTicketId, parseAdrFilenameId, parseFrontmatter,
  readBlobs, readChangeSet, readFileSafe, resolveEffectiveDiffBase, resolveInsideRepo,
  resolveRange, writeFileAtomic
} from './git.mjs';
import { loadEffectivePolicy, stableJson } from './config.mjs';
import { appendAuditRecord } from './ledger.mjs';
import { checkArchRings, patternMatchesPath } from './arch.mjs';
import { isTestFilePath } from './parsers.mjs';
import { computeAdrBodyHash, signAdrDecision, verifyAdrDecisionSignature } from './signing.mjs';

export { checkArchRings, computeAlignmentHashes };

const STRUCTURAL_PKG_KEYS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'overrides', 'resolutions', 'pnpm', 'workspaces'];
const VALID_ADR_SCOPES = new Set(['technical', 'architectural', 'product', 'contract']);

function parseListField(raw) {
  if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean);
  const str = String(raw ?? '').trim().replace(/^\[/, '').replace(/\]$/, '');
  if (!str) return [];
  return str.split(',').map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter((item) => item && !/^(?:none|n\/a|null)$/i.test(item));
}

function slugifyTitle(title) {
  return String(title || 'decision').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'decision';
}

function isBlanketFilePattern(rawPat = '') {
  const norm = String(rawPat || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!norm || !/[A-Za-z0-9_-]/.test(norm)) return true;
  if (/^\*+(?:\.[A-Za-z0-9_-]+)?$/.test(norm)) return true;
  const segs = norm.split('/').filter(Boolean);
  if (segs.every((s) => /[*?]/.test(s))) return true;
  return false;
}

function validateAdrFiles(rawFiles) {
  const out = [];
  for (const item of parseListField(rawFiles)) {
    const norm = String(item).trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!norm || /[\r\n]/.test(norm) || isBlanketFilePattern(norm)) {
      throw new Error(`Invalid ADR files entry '${item}' (must be a concrete repo-relative path or scoped glob, not a blanket wildcard).`);
    }
    if (!out.includes(norm)) out.push(norm);
  }
  return out;
}

function collectActiveTriggerFiles(repoRoot = '.') {
  try {
    const res = checkSpecDrift({ repoRoot });
    return [...new Set((res.triggers || []).filter((t) => t.type !== 'ADR_ID_COLLISION' && !/[\r\n]/.test(t.file) && !isBlanketFilePattern(t.file)).map((t) => t.file))].sort();
  } catch {
    return [];
  }
}

function parseAdrRecord(relFile, raw) {
  const { frontmatter, body } = parseFrontmatter(raw);
  const fnMeta = parseAdrFilenameId(relFile);
  const id = normalizeCanonicalAdrId(frontmatter.id, fnMeta.id);
  const headingTitle = (body.match(/^#\s+(.+)$/m) || [])[1]?.trim() || null;
  const rawSt = String(frontmatter.status || '').toLowerCase().trim();
  const status = rawSt === 'proposed' ? 'pending_approval' : rawSt || (fnMeta.isMadr ? 'informational' : 'pending_approval');
  return {
    id,
    title: frontmatter.title || headingTitle || id,
    scope: (frontmatter.scope || (fnMeta.isMadr ? 'architectural' : 'technical')).toLowerCase(),
    status,
    ticket: normalizeTicketId(frontmatter.ticket ?? frontmatter.ticketId),
    supersedes: parseListField(frontmatter.supersedes ?? frontmatter.affects),
    files: parseListField(frontmatter.files),
    decidedBy: frontmatter.decidedBy || null,
    decidedAt: frontmatter.decidedAt || null,
    decisionAlg: frontmatter.decisionAlg || null,
    decisionPrincipal: frontmatter.decisionPrincipal || null,
    decisionKeyId: frontmatter.decisionKeyId || null,
    decisionSig: frontmatter.decisionSig || null,
    bodySha256: computeAdrBodyHash(body),
    file: relFile,
    sha256: crypto.createHash('sha256').update(raw.replace(/\r\n/g, '\n')).digest('hex')
  };
}

export function listADRs(repoRoot = '.', { sha = null } = {}) {
  if (sha) {
    const files = listTree(sha, 'docs/adr', repoRoot).filter((f) => ADR_PATH_RE.test(f));
    const blobs = readBlobs(files.map((f) => `${sha}:${f}`), repoRoot);
    const out = [];
    for (const f of files) {
      const raw = blobs.get(`${sha}:${f}`);
      if (raw !== null && raw !== undefined) out.push(parseAdrRecord(f, raw));
    }
    return out;
  }
  const adrDir = path.resolve(repoRoot, 'docs/adr');
  if (!fileExists(adrDir)) return [];
  const entries = fs.readdirSync(adrDir).filter((name) => ADR_PATH_RE.test(`docs/adr/${name}`)).sort();
  const out = [];
  for (const name of entries) {
    const raw = readFileSafe(path.join(adrDir, name));
    if (raw !== null) out.push(parseAdrRecord(`docs/adr/${name}`, raw));
  }
  return out;
}

function allocateCollisionFreeAdrId(cleanTitle, nowIso, repoRoot = '.') {
  const ymd = String(nowIso || new Date().toISOString()).slice(0, 10).replace(/-/g, '');
  const existingIds = new Set(listADRs(repoRoot).map((a) => a.id));
  for (let attempt = 0; attempt < 16; attempt++) {
    const nonce = crypto.randomBytes(4).toString('hex');
    const hex = crypto.createHash('sha256').update(`${cleanTitle}\0${nowIso}\0${nonce}\0${attempt}`, 'utf8').digest('hex').slice(0, 6);
    const cand = `ADR-${ymd}-${hex}`;
    if (!existingIds.has(cand)) return cand;
  }
  return `ADR-${ymd}-${crypto.randomBytes(3).toString('hex')}`;
}

export function buildProductAdrIndexMarkdown(repoRoot = '.') {
  const adrs = listADRs(repoRoot);
  const header = ['<!-- ADR_INDEX_START -->', '| ADR ID | Title | Scope | Status | Ticket | Supersedes |', '| :--- | :--- | :--- | :--- | :--- | :--- |'];
  const rows = adrs.map(
    (a) => `| ${a.id} | ${a.title.replace(/\|/g, '\\|')} | \`${a.scope}\` | \`${a.status}\` | ${a.ticket || 'N/A'} | ${a.supersedes.length > 0 ? a.supersedes.join(', ') : 'None'} |`
  );
  return [...header, ...rows, '<!-- ADR_INDEX_END -->'].join('\n');
}

export function syncProductAdrIndex(arg = '.', opts = {}) {
  const isObj = Boolean(arg && typeof arg === 'object');
  const repoRoot = isObj ? (arg.repoRoot || '.') : arg;
  const write = isObj ? Boolean(arg.write) : (opts.write !== undefined ? Boolean(opts.write) : true);
  const prodPath = path.resolve(repoRoot, 'PRODUCT.md');
  const block = buildProductAdrIndexMarkdown(repoRoot);
  if (!fileExists(prodPath)) return { updated: false, changed: false, written: false, markdown: block };
  const raw = readFileSafe(prodPath);
  if (!raw || !raw.includes('<!-- ADR_INDEX_START -->') || !raw.includes('<!-- ADR_INDEX_END -->')) {
    return { updated: false, changed: false, written: false, markdown: block };
  }
  const updated = raw.replace(/<!-- ADR_INDEX_START -->[\s\S]*?<!-- ADR_INDEX_END -->/, () => block);
  const changed = updated !== raw;
  if (changed && write) {
    writeFileAtomic(prodPath, updated);
    return { updated: true, changed: true, written: true, markdown: block };
  }
  return { updated: false, changed, written: false, markdown: block };
}

export function createADR({
  id = null, title, scope = 'technical', ticket = null, supersedes = [], files = null,
  context = 'Describe the spec, dependency, contract, or architecture change.',
  decision = 'Document the chosen design and constraints.',
  consequences = 'Document trade-offs and reversal criteria.',
  repoRoot = '.'
} = {}) {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) throw new Error('ADR requires a non-empty --title.');
  const normScope = String(scope || 'technical').toLowerCase().trim();
  if (!VALID_ADR_SCOPES.has(normScope)) throw new Error(`Invalid ADR scope '${scope}'. Expected one of: technical, architectural, product, contract.`);

  const normTicket = normalizeTicketId(ticket) || 'N/A';
  const supList = parseListField(supersedes);
  if (normTicket !== 'N/A' && !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(normTicket)) throw new Error(`Invalid ADR ticket '${ticket}'.`);
  const badSup = supList.find((s) => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s));
  if (badSup !== undefined) throw new Error(`Invalid ADR supersedes entry '${badSup}'.`);
  const fileList = files !== null && files !== undefined ? validateAdrFiles(files) : collectActiveTriggerFiles(repoRoot);
  const now = new Date().toISOString();
  let resolvedId;
  if (id !== null && id !== undefined && String(id).trim()) {
    const rawId = String(id).trim();
    if (!/^(?:ADR-(?:\d{8}-[0-9a-f]{4,16}|\d+)|\d+)$/i.test(rawId)) {
      throw new Error(`Invalid explicit ADR id '${id}'. Expected 'ADR-NNN' or 'ADR-YYYYMMDD-<hex>'.`);
    }
    resolvedId = normalizeCanonicalAdrId(rawId);
  } else {
    resolvedId = allocateCollisionFreeAdrId(cleanTitle, now, repoRoot);
  }
  const relFile = `docs/adr/${resolvedId}-${slugifyTitle(cleanTitle)}.md`;
  const absFile = resolveInsideRepo(repoRoot, relFile);

  const md = [
    '---', `id: ${resolvedId}`, `title: ${JSON.stringify(cleanTitle)}`, `scope: ${normScope}`,
    'status: pending_approval', `ticket: ${normTicket}`, `supersedes: [${supList.join(', ')}]`, `files: [${fileList.join(', ')}]`, `createdAt: ${now}`, '---', '',
    `# ${resolvedId}: ${cleanTitle}`, '', `- **Scope**: \`${normScope}\``, '- **Status**: `pending_approval`',
    `- **Linked Ticket**: \`${normTicket}\``, `- **Supersedes / Modifies**: \`${supList.length > 0 ? supList.join(', ') : 'None'}\``, `- **Governed Files**: \`${fileList.length > 0 ? fileList.join(', ') : 'None'}\``, '',
    '## 1. Context & Spec Drift Trigger', String(context || '').trim(), '',
    '## 2. Decision', String(decision || '').trim(), '',
    '## 3. Consequences & Reversal Criteria', String(consequences || '').trim(), ''
  ].join('\n');

  writeFileAtomic(absFile, md);
  appendAuditRecord({ event: 'ADR_CREATED', metadata: { id: resolvedId, title: cleanTitle, scope: normScope, status: 'pending_approval', ticket: normTicket, files: fileList, file: relFile }, repoRoot });
  return { success: true, id: resolvedId, title: cleanTitle, scope: normScope, status: 'pending_approval', ticket: normTicket, files: fileList, file: relFile };
}

export function decideADR({ adrId, status, action, reviewer = '@reviewer', reason = '', files = null, sshKeyPath = null, repoRoot = '.' } = {}) {
  const targetId = normalizeCanonicalAdrId(adrId);
  if (!targetId) return { success: false, error: 'Missing --id for ADR decision.' };

  const rawStatus = String(status || action || '').toLowerCase().trim();
  const nextStatus = rawStatus === 'approve' || rawStatus === 'accept' || rawStatus === 'accepted'
    ? 'accepted'
    : rawStatus === 'reject' || rawStatus === 'rejected'
      ? 'rejected'
      : rawStatus === 'supersede' || rawStatus === 'superseded'
        ? 'superseded'
        : null;
  if (!nextStatus) return { success: false, error: `Invalid ADR decision '${rawStatus}'. Expected 'approve' or 'reject'.` };

  const found = listADRs(repoRoot).find((a) => a.id === targetId);
  if (!found) return { success: false, error: `ADR '${targetId}' not found in docs/adr/.` };

  let explicitFiles = null;
  if (files !== null && files !== undefined) {
    try { explicitFiles = validateAdrFiles(files); } catch (err) { return { success: false, error: err.message }; }
  }

  const absFile = resolveInsideRepo(repoRoot, found.file);
  const raw = fs.readFileSync(absFile, 'utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const now = new Date().toISOString();
  const cleanReviewer = String(reviewer || '@reviewer').trim();
  const cleanReason = String(reason || 'Reviewed and decided').trim();

  let nextFmLines;
  let restBody;
  let effectiveId = found.id;
  let effectiveScope = VALID_ADR_SCOPES.has(found.scope) ? found.scope : 'architectural';
  let effectiveFiles = found.files || [];
  let effectiveSupersedes = found.supersedes || [];

  const fmEndIdx = raw.startsWith('---\n') ? raw.indexOf('\n---', 3) : -1;
  if (fmEndIdx !== -1) {
    let rawFmLines = raw.slice(4, fmEndIdx).split('\n').filter((l) => !/^(?:decidedBy|decidedAt|decisionReason|decisionAlg|decisionPrincipal|decisionKeyId|decisionSig):\s*/.test(l));
    const filesStartIdx = rawFmLines.findIndex((l) => /^files:\s*/.test(l));
    let filesEndIdx = filesStartIdx;
    let hasBlockItems = false;
    if (filesStartIdx !== -1) {
      while (filesEndIdx + 1 < rawFmLines.length && /^\s*-\s+\S/.test(rawFmLines[filesEndIdx + 1])) {
        filesEndIdx++;
        hasBlockItems = true;
      }
    }
    const existingFilesLine = filesStartIdx !== -1 ? rawFmLines[filesStartIdx] : null;
    const hasNonEmptyFiles = Boolean(hasBlockItems || (existingFilesLine && !/^files:\s*(?:\[\s*\])?\s*$/.test(existingFilesLine)));
    const stripExistingFiles = (lines) => (filesStartIdx === -1 ? lines : [...lines.slice(0, filesStartIdx), ...lines.slice(filesEndIdx + 1)]);
    if (explicitFiles !== null) {
      rawFmLines = [...stripExistingFiles(rawFmLines), `files: [${explicitFiles.join(', ')}]`];
      effectiveFiles = explicitFiles;
    } else if (nextStatus === 'accepted' && !hasNonEmptyFiles) {
      const autoFiles = collectActiveTriggerFiles(repoRoot);
      if (autoFiles.length > 0) {
        rawFmLines = [...stripExistingFiles(rawFmLines), `files: [${autoFiles.join(', ')}]`];
        effectiveFiles = autoFiles;
      }
    }
    let replacedStatus = false;
    nextFmLines = rawFmLines.map((l) => {
      if (!replacedStatus && /^status:\s*/.test(l)) {
        replacedStatus = true;
        return `status: ${nextStatus}`;
      }
      return l;
    });
    if (!replacedStatus) nextFmLines.push(`status: ${nextStatus}`);
    restBody = raw.slice(fmEndIdx + 4).replace(/^- \*\*Status\*\*:\s*`[^`]+`/m, () => `- **Status**: \`${nextStatus}\``);
    effectiveScope = found.scope;
  } else {
    effectiveId = /^ADR-\d+$/.test(found.id) ? found.id : targetId;
    const stampFiles = explicitFiles !== null ? explicitFiles : (nextStatus === 'accepted' ? collectActiveTriggerFiles(repoRoot) : []);
    effectiveFiles = stampFiles;
    effectiveSupersedes = [];
    nextFmLines = [
      `id: ${effectiveId}`,
      `title: ${JSON.stringify(found.title)}`,
      `scope: ${effectiveScope}`,
      `status: ${nextStatus}`,
      ...(stampFiles.length > 0 ? [`files: [${stampFiles.join(', ')}]`] : [])
    ];
    restBody = `\n${raw}`;
  }

  const bodySha256 = computeAdrBodyHash(restBody);
  const sigRes = signAdrDecision(
    {
      id: effectiveId,
      scope: effectiveScope,
      status: nextStatus,
      files: effectiveFiles,
      supersedes: effectiveSupersedes,
      decidedBy: cleanReviewer,
      decidedAt: now,
      bodySha256
    },
    { repoRoot, sshKeyPathOverride: sshKeyPath }
  );
  if (!sigRes.success) return { success: false, error: sigRes.error };

  const finalReviewer = sigRes.decidedBy || cleanReviewer;
  const decisionLines = [
    `decidedBy: ${JSON.stringify(finalReviewer)}`,
    `decidedAt: ${now}`,
    `decisionReason: ${JSON.stringify(cleanReason)}`,
    `decisionAlg: ${sigRes.decisionAlg}`,
    ...(sigRes.decisionPrincipal ? [`decisionPrincipal: ${JSON.stringify(sigRes.decisionPrincipal)}`] : []),
    `decisionKeyId: ${JSON.stringify(sigRes.decisionKeyId)}`,
    `decisionSig: ${JSON.stringify(sigRes.decisionSig)}`
  ];
  const updated = `---\n${[...nextFmLines, ...decisionLines].join('\n')}\n---${restBody}`;

  writeFileAtomic(absFile, updated);
  appendAuditRecord({ event: nextStatus === 'accepted' ? 'ADR_APPROVED' : 'ADR_DECIDED', metadata: { id: targetId, status: nextStatus, reviewer: finalReviewer, decisionAlg: sigRes.decisionAlg, reason: cleanReason, file: found.file }, repoRoot });
  return { success: true, adr: listADRs(repoRoot).find((a) => a.id === targetId) };
}

function hasPackageJsonStructuralDiff(curRaw, baseRaw) {
  if (curRaw === null || curRaw === undefined) return true;
  let curPkg;
  try {
    curPkg = JSON.parse(curRaw);
  } catch {
    return true;
  }
  if (baseRaw === null || baseRaw === undefined) {
    return STRUCTURAL_PKG_KEYS.some((k) => {
      const val = curPkg[k];
      if (!val) return false;
      if (Array.isArray(val)) return val.length > 0;
      if (typeof val === 'object') return Object.keys(val).length > 0;
      return true;
    });
  }
  let basePkg;
  try {
    basePkg = JSON.parse(baseRaw);
  } catch {
    return true;
  }
  return STRUCTURAL_PKG_KEYS.some((k) => stableJson(curPkg[k] ?? null) !== stableJson(basePkg[k] ?? null));
}

function stripYamlBlockScalars(normalized) {
  const lines = normalized.split('\n');
  const out = [];
  let blockIndent = null;
  for (const line of lines) {
    if (blockIndent !== null) {
      if (!line.trim()) { out.push(''); continue; }
      const indent = line.match(/^ */)[0].length;
      if (indent > blockIndent) { out.push(''); continue; }
      blockIndent = null;
    }
    const m = line.match(/^(\s*)(?:-\s+|[^#\n]+:\s*)[|>][+-]?\d*(?:\s+#.*)?$/);
    if (m) {
      blockIndent = m[1].length;
      out.push(line.replace(/[|>][+-]?\d*(?:\s+#.*)?$/, ''));
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

function validateOpenApiContract(raw, relFile) {
  if (raw === null || raw === undefined) return `Unable to read contract file '${relFile}'.`;
  if (/\.json$/i.test(relFile)) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return `Invalid JSON in API contract '${relFile}': ${err.message}`;
    }
    const ver = parsed?.openapi ?? parsed?.swagger;
    if (!parsed || typeof parsed !== 'object' || typeof ver !== 'string' || !ver.trim()) {
      return `Contract '${relFile}' is missing non-empty string 'openapi' or 'swagger' version.`;
    }
    if (!parsed.info || typeof parsed.info !== 'object' || (!parsed.paths && !parsed.webhooks && !parsed.components)) {
      return `Contract '${relFile}' must define 'info' and at least one of 'paths', 'webhooks', or 'components'.`;
    }
    return null;
  }

  const normalized = raw.replace(/\r\n/g, '\n');
  if (!/^(?:openapi|swagger)\s*:\s*['"]?\d+\.\d+/m.test(normalized)) {
    return `YAML contract '${relFile}' is missing valid 'openapi:' or 'swagger:' version declaration.`;
  }
  if (!/^info\s*:/m.test(normalized) || !/^(?:paths|webhooks|components)\s*:/m.test(normalized)) {
    return `YAML contract '${relFile}' must define 'info:' and 'paths:', 'webhooks:', or 'components:'.`;
  }
  if (/^\t+/m.test(normalized)) {
    return `YAML contract '${relFile}' contains invalid tab indentation.`;
  }
  const scanText = stripYamlBlockScalars(normalized);
  const stack = [];
  let inSingle = false;
  let inDouble = false;
  const canOpenQuote = (idx) => idx === 0 || /[\s:\-[{,]/.test(scanText[idx - 1]);
  for (let i = 0; i < scanText.length; i++) {
    const ch = scanText[i];
    if (ch === '\\' && inDouble) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle) {
        if (scanText[i + 1] === "'") { i++; continue; }
        inSingle = false;
      } else if (canOpenQuote(i)) {
        inSingle = true;
      }
    } else if (ch === '"' && !inSingle) {
      if (inDouble) inDouble = false;
      else if (canOpenQuote(i)) inDouble = true;
    } else if (!inSingle && !inDouble) {
      if (ch === '#' && (i === 0 || /[ \t\n]/.test(scanText[i - 1]))) {
        const nl = scanText.indexOf('\n', i);
        if (nl === -1) break;
        i = nl;
        continue;
      }
      if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']');
      else if (ch === '}' || ch === ']') {
        if (stack.pop() !== ch) return `Malformed YAML flow brackets in '${relFile}'.`;
      }
    }
  }
  if (inSingle || inDouble || stack.length !== 0) {
    return `Unbalanced quotes or brackets in YAML contract '${relFile}'.`;
  }
  return null;
}

function isEmptyStarterArchPolicy(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.levels)) return false;
    const levelsEmpty = parsed.levels.every((lvl) => Array.isArray(lvl) && lvl.length === 0);
    const orderEmpty = parsed.order === undefined || (Array.isArray(parsed.order) && parsed.order.length === 0);
    return levelsEmpty && orderEmpty;
  } catch {
    return false;
  }
}

export function checkSpecDrift({ ticketId = null, baseBranch = null, changeSet = null, policyTriggers = null, repoRoot = '.' } = {}) {
  const resolvedBase = resolveEffectiveDiffBase(baseBranch, repoRoot);
  const range = changeSet ? null : resolveRange({ baseBranch: resolvedBase, head: 'HEAD', repoRoot });
  const cs = changeSet || readChangeSet({ ...range, source: 'worktree', repoRoot });
  const mergeBase = cs.baseSha && cs.baseSha !== EMPTY_TREE_SHA ? cs.baseSha : null;
  const fromCommit = cs.source === 'commit' && Boolean(cs.headSha);

  const effPolicy = loadEffectivePolicy({ repoRoot, baseSha: mergeBase, headSha: fromCommit ? cs.headSha : null, changedPaths: cs.paths });
  const triggers = [...(policyTriggers ?? effPolicy.policyTriggers)];
  const archPolicyRel = String(effPolicy.config?.archlens?.policyPath || '.archlens/policy.json').replace(/\\/g, '/').replace(/^\.\//, '');
  const contractErrors = [];
  const DELETED_GOVERNANCE_RE =
    /^(?:PRODUCT\.md|docs\/PRD\.md|docs\/SRS\.md|docs\/specs\/.+\.md|docs\/adr\/(?:ADR-(?:\d{8}-[0-9a-f]{4,16}|\d+)[^/]*|\d+-[^/]+)\.md|docs\/AUDIT_CHAIN\.jsonl|docs\/audit\/records\/.+\.json|docs\/audit-archive\/.+\.jsonl|\.archlens\/policy\.json|\.agent\/allowed_signers|\.github\/workflows\/[^/]+\.ya?ml)$|(?:^|\/)(?:package\.json|Cargo\.toml|pyproject\.toml|requirements[^/]*\.txt|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|prisma\/schema\.prisma)$|\.(?:sql|graphql|proto)$|(?:openapi|swagger).*\.(?:json|ya?ml)$/i;

  const activeEntries = cs.entries.filter((e) => e.status !== 'D' && e.newMode !== '160000');
  const isPolicyRel = (p) => p === '.archlens/policy.json' || p === archPolicyRel;
  const needsCurBlob = (p) => p === 'PRODUCT.md' || isPolicyRel(p) || /(?:^|\/)package\.json$/.test(p) || /(?:openapi|swagger).*\.(?:json|ya?ml)$/i.test(p);
  const entryByPath = new Map(activeEntries.map((e) => [e.path, e]));
  const headSpecs = fromCommit
    ? activeEntries.filter((e) => needsCurBlob(e.path)).map((e) => (!/^0+$/.test(e.newOid) ? e.newOid : `${cs.headSha}:${e.path}`))
    : [];
  const baseAdrPaths = mergeBase ? listTree(mergeBase, 'docs/adr', repoRoot).filter((f) => ADR_PATH_RE.test(f)) : [];
  const baseSpecs = mergeBase
    ? [
        ...activeEntries.filter((e) => e.path === 'PRODUCT.md' || isPolicyRel(e.path) || /(?:^|\/)package\.json$/.test(e.path)).map((e) => `${mergeBase}:${e.path}`),
        ...baseAdrPaths.map((f) => `${mergeBase}:${f}`)
      ]
    : [];
  const blobCache = readBlobs([...headSpecs, ...baseSpecs], repoRoot);
  const readCur = (rel) => {
    if (!fromCommit) return readFileSafe(path.resolve(repoRoot, rel));
    const ent = entryByPath.get(rel);
    const key = ent && !/^0+$/.test(ent.newOid) ? ent.newOid : `${cs.headSha}:${rel}`;
    return blobCache.get(key) ?? null;
  };
  const readBase = (rel) => (mergeBase ? blobCache.get(`${mergeBase}:${rel}`) ?? null : null);

  for (const entry of cs.entries) {
    const rel = entry.path;
    if (entry.status === 'D' || entry.newMode === '160000') {
      if (rel === archPolicyRel || (DELETED_GOVERNANCE_RE.test(rel) && !isTestFilePath(rel))) {
        triggers.push({ file: rel, type: 'SPEC_DELETED', scope: 'architectural' });
        if (rel === 'docs/AUDIT_CHAIN.jsonl' || /^docs\/(?:audit\/records|audit-archive)\//i.test(rel)) {
          contractErrors.push(`Audit record '${rel}' cannot be deleted.`);
        }
      }
      continue;
    }

    if (rel === 'PRODUCT.md' || rel === 'docs/PRD.md' || rel === 'docs/SRS.md' || /^docs\/specs\/.+\.md$/.test(rel)) {
      if (rel === 'PRODUCT.md' && mergeBase) {
        const baseProd = readBase('PRODUCT.md');
        const curProd = readCur('PRODUCT.md');
        const stripIndex = (s) => String(s || '').replace(/\r\n/g, '\n').replace(/<!-- ADR_INDEX_START -->[\s\S]*?<!-- ADR_INDEX_END -->/, '').trim();
        if (baseProd !== null && curProd !== null && stripIndex(baseProd) === stripIndex(curProd)) continue;
      }
      triggers.push({ file: rel, type: 'CONSTITUTION_OR_SPEC_DRIFT', scope: 'product' });
      continue;
    }

    if (rel === '.archlens/policy.json' || rel === archPolicyRel) {
      if (effPolicy.policySource === 'bootstrap' && entry.status === 'A' && readBase(rel) === null && isEmptyStarterArchPolicy(readCur(rel))) {
        continue;
      }
      triggers.push({ file: rel, type: 'ARCHITECTURE_POLICY_DRIFT', scope: 'architectural' });
      continue;
    }

    if (/(?:^|\/)package\.json$/.test(rel)) {
      if (hasPackageJsonStructuralDiff(readCur(rel), readBase(rel))) {
        triggers.push({ file: rel, type: 'DEPENDENCY_DRIFT', scope: 'technical' });
      }
      continue;
    }

    if (/(?:^|\/)(?:Cargo\.toml|pyproject\.toml|requirements[^/]*\.txt|go\.mod|pom\.xml|build\.gradle(?:\.kts)?)$/.test(rel)) {
      triggers.push({ file: rel, type: 'DEPENDENCY_DRIFT', scope: 'technical' });
      continue;
    }

    if (!isTestFilePath(rel) && (/\.(?:sql|graphql|proto)$/i.test(rel) || /(?:^|\/)prisma\/schema\.prisma$/.test(rel))) {
      triggers.push({ file: rel, type: 'SCHEMA_OR_CONTRACT_DRIFT', scope: 'contract' });
      continue;
    }

    if (!isTestFilePath(rel) && /(?:openapi|swagger).*\.(?:json|ya?ml)$/i.test(rel)) {
      const parseErr = validateOpenApiContract(readCur(rel), rel);
      if (parseErr) {
        contractErrors.push(parseErr);
        triggers.push({ file: rel, type: 'CONTRACT_PARSE_ERROR', scope: 'contract', error: parseErr });
      } else {
        triggers.push({ file: rel, type: 'API_CONTRACT_DRIFT', scope: 'contract' });
      }
    }
  }

  const allAdrs = listADRs(repoRoot, { sha: fromCommit ? cs.headSha : null });
  const normTicket = normalizeTicketId(ticketId);
  const diffAdrFiles = new Set(cs.paths.filter((f) => ADR_PATH_RE.test(f)));
  const deletedPaths = new Set(cs.entries.filter((e) => e.status === 'D' || e.newMode === '160000').map((e) => e.path));
  const gitlinkReplacedPaths = new Set(cs.entries.filter((e) => e.newMode === '160000').map((e) => e.path));
  const baseExactPaths = new Set(baseAdrPaths);
  const baseAdrFileById = new Map();
  const baseNonGovernablePaths = new Set();
  const baseNonGovernableIds = new Set();
  const baseAdrMetaByPath = new Map();
  for (const relBase of baseAdrPaths) {
    const baseRaw = readBase(relBase);
    if (baseRaw === null) continue;
    const fm = parseFrontmatter(baseRaw).frontmatter || {};
    const normId = normalizeCanonicalAdrId(fm.id, parseAdrFilenameId(relBase).id);
    const baseScope = String(fm.scope || 'technical').toLowerCase();
    if (normId) baseAdrMetaByPath.set(relBase.toLowerCase(), { id: normId, scope: baseScope });
    if (normId && !baseAdrFileById.has(normId)) baseAdrFileById.set(normId, relBase);
    const baseStatus = String(fm.status || '').toLowerCase();
    if (baseStatus === 'accepted' || baseStatus === 'superseded' || baseStatus === 'rejected' || !baseStatus) {
      baseNonGovernablePaths.add(relBase.toLowerCase());
      if (normId) baseNonGovernableIds.add(normId);
      if (gitlinkReplacedPaths.has(relBase)) triggers.push({ file: relBase, type: 'ADR_MUTATION', scope: 'architectural' });
    }
  }

  // O4: Also check base tip (origin/<resolvedBase> / <resolvedBase>) for ADR ID collisions added on concurrent branches
  let tipCommit = '';
  for (const cand of [`origin/${resolvedBase}`, resolvedBase]) {
    const sha = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${cand}^{commit}`], repoRoot) || '').trim();
    if (sha) { tipCommit = sha; break; }
  }
  const headForTipCheck = cs.headSha || (gitOutput(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], repoRoot) || '').trim();
  const isHistoricalHead = Boolean(
    fromCommit &&
      tipCommit &&
      headForTipCheck &&
      headForTipCheck !== mergeBase &&
      gitExec(['merge-base', '--is-ancestor', '--end-of-options', headForTipCheck, tipCommit], repoRoot).status === 0
  );
  if (tipCommit && tipCommit !== mergeBase && !isHistoricalHead) {
    const tipAdrPaths = listTree(tipCommit, 'docs/adr', repoRoot).filter((f) => ADR_PATH_RE.test(f));
    const tipBlobs = tipAdrPaths.length > 0 ? readBlobs(tipAdrPaths.map((f) => `${tipCommit}:${f}`), repoRoot) : new Map();
    for (const relTip of tipAdrPaths) {
      const tipRaw = tipBlobs.get(`${tipCommit}:${relTip}`) ?? null;
      const fm = tipRaw ? parseFrontmatter(tipRaw).frontmatter || {} : {};
      const normId = normalizeCanonicalAdrId(fm.id, parseAdrFilenameId(relTip).id);
      if (normId && !baseAdrFileById.has(normId)) baseAdrFileById.set(normId, relTip);
    }
  }

  const invalidAdrFiles = new Set();
  const supersededBaseAdrMeta = new Map();
  const collisionMessages = [];
  for (const a of allAdrs) {
    if (!diffAdrFiles.has(a.file)) continue;
    if (!baseExactPaths.has(a.file) && baseAdrFileById.has(a.id) && !deletedPaths.has(baseAdrFileById.get(a.id))) {
      const conflictsWith = baseAdrFileById.get(a.id);
      invalidAdrFiles.add(a.file);
      triggers.push({ file: a.file, type: 'ADR_ID_COLLISION', scope: 'architectural', conflictsWith });
      collisionMessages.push(`ADR_ID_COLLISION: ${a.id} already exists on ${resolvedBase} as ${conflictsWith}; renumber this ADR`);
    } else if (baseNonGovernablePaths.has(a.file.toLowerCase()) || baseNonGovernableIds.has(a.id)) {
      invalidAdrFiles.add(a.file);
      const baseMeta = baseAdrMetaByPath.get(a.file.toLowerCase()) || null;
      if (a.status === 'superseded' && baseMeta && a.id === baseMeta.id) {
        supersededBaseAdrMeta.set(a.file, baseMeta);
      }
      triggers.push({ file: a.file, type: 'ADR_MUTATION', scope: 'architectural' });
    }
  }

  const relevantAdrs = allAdrs.filter((a) => {
    if (invalidAdrFiles.has(a.file)) return a.status === 'pending_approval' || a.status === 'rejected';
    if (diffAdrFiles.has(a.file)) return true;
    if (triggers.length === 0 && normTicket && a.ticket === normTicket) return true;
    return false;
  });

  const adrVerifyBase = !isHistoricalHead && tipCommit ? tipCommit : mergeBase;
  const unsignedAdrs = relevantAdrs.filter((a) => {
    if (a.status !== 'accepted' || !diffAdrFiles.has(a.file)) return false;
    return !verifyAdrDecisionSignature(a, { repoRoot, baseSha: adrVerifyBase, headSha: fromCommit ? cs.headSha : null }).valid;
  });
  const unsignedSet = new Set(unsignedAdrs.map((a) => a.file));
  const blockingAdrs = [
    ...relevantAdrs.filter((a) => a.status === 'pending_approval' || a.status === 'rejected'),
    ...unsignedAdrs
  ];
  const acceptedAdrs = relevantAdrs.filter((a) => a.status === 'accepted' && !unsignedSet.has(a.file));

  if (contractErrors.length > 0) {
    return {
      passed: false,
      triggers,
      linkedADRs: acceptedAdrs.map((a) => a.id),
      blockingADRs: blockingAdrs.map((a) => a.id),
      remediationCommand: 'Fix malformed API contract syntax before running sealit drift.',
      message: `CONTRACT_PARSE_ERROR: ${contractErrors.join('; ')}`
    };
  }

  if (collisionMessages.length > 0) {
    return {
      passed: false,
      triggers,
      linkedADRs: acceptedAdrs.map((a) => a.id),
      blockingADRs: blockingAdrs.map((a) => a.id),
      remediationCommand: 'Renumber colliding ADR files using sealit adr create.',
      message: collisionMessages.join('; ')
    };
  }

  if (triggers.length === 0) {
    if (blockingAdrs.length > 0) {
      return {
        passed: false,
        triggers: [],
        linkedADRs: [],
        blockingADRs: blockingAdrs.map((a) => a.id),
        remediationCommand: `node .agent/scripts/sealit-engine.mjs adr decide --id ${blockingAdrs[0].id} --status approve --reviewer "@reviewer" --reason "<rationale>"`,
        message:
        unsignedAdrs.length > 0
          ? `UNSIGNED_ADR_DECISION: ADR(s) ${unsignedAdrs.map((a) => a.id).join(', ')} lack a valid cryptographic decision signature; run 'sealit adr decide --status approve'.`
          : `UNAPPROVED_ADR_DRIFT: ADR(s) ${blockingAdrs.map((a) => `${a.id} (${a.status})`).join(', ')} require approval.`
      };
    }
    return {
      passed: true,
      triggers: [],
      linkedADRs: acceptedAdrs.map((a) => a.id),
      blockingADRs: [],
      remediationCommand: '',
      message: 'Zero undeclared spec, dependency, schema, or contract drift detected.'
    };
  }

  const isTriggerCovered = (t) => {
    const needsArch = t.type === 'GATE_POLICY_DRIFT' || t.type === 'ARCHITECTURE_POLICY_DRIFT' || t.type === 'SPEC_DELETED' || t.type === 'ADR_MUTATION';
    const supMeta = t.type === 'ADR_MUTATION' ? supersededBaseAdrMeta.get(t.file) || null : null;
    return acceptedAdrs.some((a) => {
      if (supMeta && a.supersedes.some((s) => normalizeCanonicalAdrId(s) === supMeta.id)) {
        return supMeta.scope !== 'architectural' || a.scope === 'architectural';
      }
      if (needsArch && a.scope !== 'architectural') return false;
      return Array.isArray(a.files) && a.files.some((pat) => {
        if (isBlanketFilePattern(pat)) return false;
        if (t.type === 'GATE_POLICY_DRIFT' && !pat.includes('/') && !pat.includes('.') && pat !== t.file) return false;
        return patternMatchesPath(pat, t.file);
      });
    });
  };
  const uncoveredTriggers = triggers.filter((t) => !isTriggerCovered(t));
  const passed = blockingAdrs.length === 0 && uncoveredTriggers.length === 0;
  const uncoveredFiles = [...new Set(uncoveredTriggers.map((t) => t.file))];
  const reqScope = uncoveredTriggers.some((t) => t.type === 'GATE_POLICY_DRIFT' || t.type === 'ARCHITECTURE_POLICY_DRIFT' || t.type === 'SPEC_DELETED' || t.type === 'ADR_MUTATION')
    ? 'architectural'
    : uncoveredTriggers[0]?.scope || triggers[0].scope || 'technical';
  return {
    passed,
    triggers,
    uncoveredTriggers,
    linkedADRs: acceptedAdrs.map((a) => a.id),
    blockingADRs: blockingAdrs.map((a) => a.id),
    remediationCommand:
      blockingAdrs.length > 0
        ? `node .agent/scripts/sealit-engine.mjs adr decide --id ${blockingAdrs[0].id} --status approve --reviewer "@reviewer" --reason "<rationale>"`
        : `node .agent/scripts/sealit-engine.mjs adr create --title "<decision>" --scope ${reqScope} --ticket ${normTicket || '<id>'} --files "${uncoveredFiles.join(',')}"`,
    message: passed
      ? `Spec drift verified and governed by ${acceptedAdrs.map((a) => a.id).join(', ')}.`
      : unsignedAdrs.length > 0
        ? `UNSIGNED_ADR_DECISION: ADR(s) ${unsignedAdrs.map((a) => a.id).join(', ')} lack a valid cryptographic decision signature; run 'sealit adr decide --status approve'.`
        : blockingAdrs.length > 0
          ? `UNAPPROVED_ADR_DRIFT: ADR(s) ${blockingAdrs.map((a) => `${a.id} (${a.status})`).join(', ')} require explicit approval.`
        : `UNDECLARED_SPEC_DRIFT: ${uncoveredTriggers.length} structural change(s) (${uncoveredFiles.join(', ')}) require an accepted ADR covering them in docs/adr/.`
  };
}
