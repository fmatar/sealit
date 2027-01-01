import fs from 'node:fs';
import path from 'node:path';
import { assertNoSymlinkAncestors, fileExists, hasBranch, readFileSafe, writeFileAtomic } from './git.mjs';
import { DEFAULT_CI_RUNS_ON, DEFAULT_QUALITY_GATE_CHECK, detectStack, isEngineOwnerRepo, loadConfig } from './config.mjs';

// The generated workflow only installs with npm. A pnpm/yarn cache would need extra tooling, and yarn-berry's
// `yarnPath` would execute repository JavaScript inside setup-node, before the receipt is verified.
const NODE_CACHE_LOCKFILES = Object.freeze({ npm: ['package-lock.json', 'npm-shrinkwrap.json'], yarn: ['yarn.lock'], pnpm: ['pnpm-lock.yaml'] });

export const PINNED_GITHUB_ACTIONS = Object.freeze({
  checkout: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7',
  setupNode: 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7',
  cacheRestore: 'actions/cache/restore@0057852bfaa89a56745cba8c7296529d2fc39830 # v4',
  cacheSave: 'actions/cache/save@0057852bfaa89a56745cba8c7296529d2fc39830 # v4',
  setupPython: 'actions/setup-python@a26af69be951a213d495a4c3e4e4022e16d87065 # v5',
  setupGo: 'actions/setup-go@40f1582b2485089dde7abd97c1529aa768e1baff # v5',
  setupJava: 'actions/setup-java@cf277c60eb25467037889841efdb72551f06f6c3 # v4',
  pnpmSetup: 'pnpm/action-setup@b906affcce14559ad1aafd4ab0e942779e9f58b1 # v4',
  setupBun: 'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2',
  rustToolchain: 'dtolnay/rust-toolchain@e3de266d830a87de7ef0d2a8fd0427848d6e58f1 # stable',
  installAction: 'taiki-e/install-action@060e1ca5efb86145f8fb4674e9806917e262b5a8 # cargo-llvm-cov',
  sealitAction: 'fmatar/sealit-action@e1558ce8460a1065689cfc4f9cf109f42838e9b1 # v1'
});

export function buildCheckOnlyWorkflow({ repoRoot = null } = {}) {
  const usesMasterOnly = Boolean(repoRoot && fileExists(path.join(path.resolve(repoRoot), '.git')) && !hasBranch('main', repoRoot) && hasBranch('master', repoRoot));
  const primaryBranch = usesMasterOnly ? 'master' : 'main';
  return `name: Sealit Check

on:
  pull_request:
    branches: [${primaryBranch}]

permissions:
  contents: read
  pull-requests: write

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout Code
        uses: ${PINNED_GITHUB_ACTIONS.checkout}
        with:
          fetch-depth: 0
          persist-credentials: false

      - name: Run Sealit Check
        uses: ${PINNED_GITHUB_ACTIONS.sealitAction}
        with:
          fail-on: survived
`;
}

function detectNodeCache(repoRoot = null) {
  if (!repoRoot) return null;
  return NODE_CACHE_LOCKFILES.npm.some((f) => fileExists(path.resolve(repoRoot, f))) ? 'npm' : null;
}

function detectWorkflowLanguages(repoRoot = null, explicitLanguages = null) {
  if (Array.isArray(explicitLanguages) && explicitLanguages.length > 0) {
    return [...new Set(explicitLanguages.map((l) => String(l || '').trim().toLowerCase()).filter(Boolean))];
  }
  if (!repoRoot) return ['javascript'];
  let config = null;
  try {
    const loaded = loadConfig(repoRoot);
    config = loaded.exists ? loaded.config : null;
  } catch {
    config = null;
  }
  const langs = (Array.isArray(config?.modules) ? config.modules : []).map((m) => String(m?.language || '').trim().toLowerCase()).filter(Boolean);
  if (langs.length > 0) return [...new Set(langs)];
  const detected = detectStack(repoRoot).language;
  return detected ? [detected] : ['javascript'];
}

function detectJsPackageManager(repoRoot = null) {
  if (!repoRoot) return 'npm';
  if (fileExists(path.resolve(repoRoot, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fileExists(path.resolve(repoRoot, 'yarn.lock'))) return 'yarn';
  if (fileExists(path.resolve(repoRoot, 'bun.lock')) || fileExists(path.resolve(repoRoot, 'bun.lockb'))) return 'bun';
  return 'npm';
}

function buildPolyglotInstallSteps(languages, repoRoot) {
  const langSet = new Set(languages);
  const steps = [];
  const hasJs = langSet.has('javascript') || langSet.has('typescript') || langSet.has('generic') || (repoRoot && fileExists(path.resolve(repoRoot, 'package.json')));
  if (hasJs || languages.length === 0) {
    const pm = detectJsPackageManager(repoRoot);
    if (pm === 'pnpm') {
      let hasPkgMgr = false;
      try { hasPkgMgr = Boolean(JSON.parse(readFileSafe(path.join(repoRoot, 'package.json')) || '{}')?.packageManager); } catch {}
      const pnpmWith = hasPkgMgr ? '' : `\n        with:\n          version: 9`;
      steps.push(`      - name: Setup pnpm
        uses: ${PINNED_GITHUB_ACTIONS.pnpmSetup}${pnpmWith}

      - name: Install Dependencies
        run: pnpm install --frozen-lockfile`);
    } else if (pm === 'yarn') {
      steps.push(`      - name: Install Dependencies
        run: |
          corepack enable
          yarn install --immutable || yarn install --frozen-lockfile`);
    } else if (pm === 'bun') {
      steps.push(`      - name: Setup Bun
        uses: ${PINNED_GITHUB_ACTIONS.setupBun}

      - name: Install Dependencies
        run: bun install --frozen-lockfile`);
    } else {
      steps.push(`      - name: Install Dependencies
        run: |
          if [ -f "package-lock.json" ]; then
            npm ci --no-audit --no-fund
          elif [ -f "package.json" ]; then
            npm install --no-audit --no-fund
          fi`);
    }
  }
  if (langSet.has('python')) {
    steps.push(`      - name: Setup Python Runtime
        uses: ${PINNED_GITHUB_ACTIONS.setupPython}
        with:
          python-version: "3.12"

      - name: Install Python Dependencies
        run: |
          python -m pip install --upgrade pip
          if [ -f "requirements.txt" ]; then
            pip install -r requirements.txt
          fi
          if [ -f "pyproject.toml" ]; then
            pip install -e ".[dev]" || pip install -e .
          fi`);
  }
  if (langSet.has('go')) {
    steps.push(`      - name: Setup Go Runtime
        uses: ${PINNED_GITHUB_ACTIONS.setupGo}
        with:
          go-version-file: go.mod

      - name: Download Go Modules
        run: go mod download`);
  }
  if (langSet.has('rust')) {
    steps.push(`      - name: Setup Rust Toolchain
        uses: ${PINNED_GITHUB_ACTIONS.rustToolchain}
        with:
          components: clippy, llvm-tools-preview

      - name: Install Rust Coverage Tool
        uses: ${PINNED_GITHUB_ACTIONS.installAction}

      - name: Fetch Rust Dependencies
        run: cargo fetch`);
  }
  if (langSet.has('java')) {
    steps.push(`      - name: Setup Java Runtime
        uses: ${PINNED_GITHUB_ACTIONS.setupJava}
        with:
          distribution: temurin
          java-version: "21"`);
  }
  return steps.join('\n\n');
}

function sanitizeRunsOn(runsOn) {
  const cleanStr = (s) => String(s || '').replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim();
  if (Array.isArray(runsOn)) {
    const cleaned = runsOn.map(cleanStr).filter(Boolean);
    return cleaned.length > 0 ? JSON.stringify(cleaned) : DEFAULT_CI_RUNS_ON;
  }
  const s = cleanStr(runsOn);
  if (!s) return DEFAULT_CI_RUNS_ON;
  if (/^\$\{\{[\s\S]*\}\}$/.test(s)) return s;
  return /[:#[\]{}&*!|>'"%@`]/.test(s) ? JSON.stringify(s) : s;
}

function hasStrykerMutation(repoRoot = null) {
  if (!repoRoot) return false;
  if (fileExists(path.resolve(repoRoot, 'stryker.config.json'))) return true;
  try {
    const loaded = loadConfig(repoRoot);
    const mods = Array.isArray(loaded.config?.modules) ? loaded.config.modules : [];
    return mods.some((m) => /stryker/i.test(String(m?.commands?.mutation || '')));
  } catch {
    return false;
  }
}

export function buildQualityGateWorkflow({
  runsOn = DEFAULT_CI_RUNS_ON,
  checkName = DEFAULT_QUALITY_GATE_CHECK,
  repoRoot = null,
  languages = null
} = {}) {
  const runsOnYaml = sanitizeRunsOn(runsOn);
  const safeCheckName = String(checkName || DEFAULT_QUALITY_GATE_CHECK).replace(/[\r\n]+/g, ' ');
  const nodeCache = detectNodeCache(repoRoot);
  const ownerRepo = Boolean(repoRoot && isEngineOwnerRepo({ repoRoot }));
  const detectedLangs = detectWorkflowLanguages(repoRoot, languages);
  const useStrykerCache = hasStrykerMutation(repoRoot);
  let repoCfg = null;
  if (repoRoot) {
    try { const l = loadConfig(repoRoot); repoCfg = l.exists ? l.config : null; } catch {}
  }
  const cfgLevel = Number.isInteger(repoCfg?.level) ? repoCfg.level : 3;
  const usesMasterOnly = Boolean(repoRoot && fileExists(path.join(path.resolve(repoRoot), '.git')) && !hasBranch('main', repoRoot) && hasBranch('master', repoRoot));
  const primaryBranch = usesMasterOnly ? 'master' : 'main';
  const isTrunk = repoCfg?.branching === 'trunk' || (repoRoot && fileExists(path.join(path.resolve(repoRoot), '.git')) && !hasBranch('develop', repoRoot) && repoCfg?.branching !== 'gitflow');
  const triggerBranches = isTrunk ? `[${primaryBranch}]` : `[${primaryBranch}, develop]`;
  if (cfgLevel === 2) {
    return `name: Sealit Drift Guard

on:
  push:
    branches: ${triggerBranches}
  pull_request:
    branches: ${triggerBranches}

permissions:
  contents: read

concurrency:
  group: sealit-drift-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  drift-guard:
    name: ${JSON.stringify(safeCheckName)}
    runs-on: ${runsOnYaml}

    steps:
      - name: Checkout Code
        uses: ${PINNED_GITHUB_ACTIONS.checkout}
        with:
          fetch-depth: 0
          persist-credentials: false

      - name: Setup Node.js Runtime
        uses: ${PINNED_GITHUB_ACTIONS.setupNode}
        with:
          node-version: "lts/*"${nodeCache ? `\n          cache: '${nodeCache}'` : '\n          package-manager-cache: false'}

      - name: Verify Spec, Dependency & Contract Drift
        run: |
          node .agent/scripts/sealit-engine.mjs config check
          node .agent/scripts/sealit-engine.mjs drift
`;
  }
  // No npm lockfile: also disable setup-node's packageManager-driven auto caching (package.json is PR-controlled).
  const cacheLine = nodeCache ? `\n          cache: '${nodeCache}'` : '\n          package-manager-cache: false';
  const ownerGuardStep = ownerRepo
    ? `      - name: Require Self-Hosted Runner Policy
        if: (github.repository == 'fmatar/sealit' || github.repository == 'fmatar/agentic-sdlc-framework') && runner.environment == 'github-hosted'
        run: |
          echo "::error::This repository must run exclusively on self-hosted runners (configure vars.SEALIT_RUNS_ON)."
          exit 1

`
    : '';
  const installSteps = buildPolyglotInstallSteps(detectedLangs, repoRoot);
  const lockHashExpr = "${{ hashFiles('package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock*') || 'nolock' }}";
  const strykerRestoreStep = useStrykerCache
    ? `\n\n      - name: Clean Untrusted Stryker Cache
        run: rm -rf .agent/.cache/gate-cache.json reports/stryker*-incremental.json

      - name: Restore Stryker Incremental Cache
        uses: ${PINNED_GITHUB_ACTIONS.cacheRestore}
        with:
          path: |
            .agent/.cache/gate-cache.json
            reports/stryker*-incremental.json
          key: sealit-stryker-\${{ runner.os }}-${lockHashExpr}-\${{ github.event_name == 'pull_request' && github.base_ref || github.ref_name }}-\${{ github.sha }}
          restore-keys: |
            sealit-stryker-\${{ runner.os }}-${lockHashExpr}-\${{ github.event_name == 'pull_request' && github.base_ref || github.ref_name }}-
            sealit-stryker-\${{ runner.os }}-${lockHashExpr}-develop-
            sealit-stryker-\${{ runner.os }}-${lockHashExpr}-${primaryBranch}-`
    : '';
  const saveCond = isTrunk
    ? `github.event_name == 'push' && github.ref == 'refs/heads/${primaryBranch}'`
    : `github.event_name == 'push' && (github.ref == 'refs/heads/develop' || github.ref == 'refs/heads/${primaryBranch}')`;
  const strykerSaveStep = useStrykerCache
    ? `\n\n      - name: Save Stryker Incremental Cache
        if: ${saveCond}
        uses: ${PINNED_GITHUB_ACTIONS.cacheSave}
        with:
          path: |
            .agent/.cache/gate-cache.json
            reports/stryker*-incremental.json
          key: sealit-stryker-\${{ runner.os }}-${lockHashExpr}-\${{ github.ref_name }}-\${{ github.sha }}`
    : '';
  const gateStep = ownerRepo
    ? `      - name: Verify Universal Quality Gate & Hash-Chain Audit Ledger
        env:
          SEALIT_RECEIPT_KEY: ci-dummy-test-key
          SDLC_RECEIPT_KEY: ci-dummy-test-key
        run: |
          if [ -f ".agent/scripts/sealit-engine.mjs" ]; then
            node .agent/scripts/sealit-engine.mjs config check
            node .agent/scripts/sealit-engine.mjs verify --chain-only
            node .agent/scripts/sealit-engine.mjs skill-audit
            node .agent/scripts/sealit-engine.mjs gate
          else
            npm test
          fi`
    : `      - name: Verify Universal Quality Gate & Hash-Chain Audit Ledger
        env:
          SEALIT_RECEIPT_KEY: ci-dummy-test-key
          SDLC_RECEIPT_KEY: ci-dummy-test-key
          BASE_REF: \${{ github.base_ref }}
        run: |
          GATE_BIN=""
          if [ "\${GITHUB_EVENT_NAME}" = "pull_request" ] && [ -n "$BASE_REF" ]; then
            for eng in sealit-engine.mjs sdlc-engine.mjs; do
              if git cat-file -e "origin/$BASE_REF:.agent/scripts/$eng" 2>/dev/null; then
                TRUSTED_GATE_DIR="$(mktemp -d)"
                trap 'rm -rf "$TRUSTED_GATE_DIR"' EXIT
                git archive "origin/$BASE_REF" .agent/scripts | tar -x -C "$TRUSTED_GATE_DIR"
                GATE_BIN="$TRUSTED_GATE_DIR/.agent/scripts/$eng"
                break
              fi
            done
          fi
          if [ -z "$GATE_BIN" ] && [ -f ".agent/scripts/sealit-engine.mjs" ]; then
            GATE_BIN=".agent/scripts/sealit-engine.mjs"
          fi
          if [ -n "$GATE_BIN" ]; then
            node "$GATE_BIN" config check
            node "$GATE_BIN" verify --chain-only
            node "$GATE_BIN" skill-audit
            node "$GATE_BIN" gate
          else
            npm test
          fi`;
  const branchFlowStep = isTrunk
    ? ''
    : `
      - name: Enforce Branch Flow Policy
        if: github.event_name == 'pull_request' && (github.base_ref == 'main' || github.base_ref == 'master')
        env:
          HEAD_REF: \${{ github.head_ref }}
          PR_HEAD_REPO: \${{ github.event.pull_request.head.repo.full_name }}
          BASE_REPO: \${{ github.repository }}
        run: |
          if git show-ref --verify --quiet refs/remotes/origin/develop && { [ "$PR_HEAD_REPO" != "$BASE_REPO" ] || [ "$HEAD_REF" != "develop" ]; }; then
            echo "::error::Pull requests targeting '${primaryBranch}' must originate exclusively from same-repo 'develop' (got '$PR_HEAD_REPO:$HEAD_REF')."
            exit 1
          fi
`;
  return `name: Sealit Quality Gate

on:
  push:
    branches: ${triggerBranches}
  pull_request:
    branches: ${triggerBranches}

permissions:
  contents: read

concurrency:
  group: sealit-gate-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  quality-gate:
    name: ${JSON.stringify(safeCheckName)}
    runs-on: ${runsOnYaml}

    steps:
${ownerGuardStep}      - name: Block Unverified Fork Pull Requests
        if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository
        env:
          PR_HEAD_REPO: \${{ github.event.pull_request.head.repo.full_name }}
          PR_NUMBER: \${{ github.event.pull_request.number }}
        run: |
          echo "::error::Fork pull request ($PR_HEAD_REPO) requires maintainer branch verification and a signed Stage 7 gate receipt (import locally with: sealit fork-pr $PR_NUMBER)."
          exit 1

      - name: Checkout Code
        uses: ${PINNED_GITHUB_ACTIONS.checkout}
        with:
          fetch-depth: 0
          persist-credentials: false
${branchFlowStep}
      - name: Setup Node.js Runtime
        uses: ${PINNED_GITHUB_ACTIONS.setupNode}
        with:
          node-version: "lts/*"${cacheLine}

      - name: Verify Signed Stage 7 Gate Receipt
        if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository
        env:
          SEALIT_RECEIPT_KEY: \${{ secrets.SEALIT_RECEIPT_KEY || secrets.SDLC_RECEIPT_KEY }}
          SDLC_RECEIPT_KEY: \${{ secrets.SEALIT_RECEIPT_KEY || secrets.SDLC_RECEIPT_KEY }}
          PR_HEAD_SHA: \${{ github.event.pull_request.head.sha }}
          BASE_REF: \${{ github.base_ref }}
          GITHUB_HEAD_REF: \${{ github.head_ref }}
        run: |
          if [ -z "$SEALIT_RECEIPT_KEY" ] && ! git cat-file -e "origin/$BASE_REF:.agent/allowed_signers" 2>/dev/null; then
            echo "::error::Missing SEALIT_RECEIPT_KEY secret (and no .agent/allowed_signers on base branch)."
            exit 1
          fi
          TRUSTED_DIR="$(mktemp -d)"
          trap 'rm -rf "$TRUSTED_DIR"' EXIT
          if git cat-file -e "origin/$BASE_REF:.agent/scripts/sealit-engine.mjs" 2>/dev/null; then
            git archive "origin/$BASE_REF" .agent/scripts | tar -x -C "$TRUSTED_DIR"
            ENGINE_BIN="$TRUSTED_DIR/.agent/scripts/sealit-engine.mjs"
          elif git cat-file -e "origin/$BASE_REF:.agent/scripts/sdlc-engine.mjs" 2>/dev/null; then
            git archive "origin/$BASE_REF" .agent/scripts | tar -x -C "$TRUSTED_DIR"
            ENGINE_BIN="$TRUSTED_DIR/.agent/scripts/sdlc-engine.mjs"
          else
            echo "::error::Missing .agent/scripts/sealit-engine.mjs on base branch 'origin/$BASE_REF'; refusing to execute untrusted PR code with SEALIT_RECEIPT_KEY."
            exit 1
          fi
          git fetch --no-tags origin +refs/notes/sealit:refs/notes/sealit 2>/dev/null || true
          if { [ "$BASE_REF" = "main" ] || [ "$BASE_REF" = "master" ]; } && [ "$GITHUB_HEAD_REF" = "develop" ]; then
            node "$ENGINE_BIN" guard verify --sha "$PR_HEAD_SHA"
          else
            node "$ENGINE_BIN" guard verify --sha "$PR_HEAD_SHA" --branch "$GITHUB_HEAD_REF"
          fi

${installSteps}${strykerRestoreStep}

${gateStep}${strykerSaveStep}
`;
}

const SEALIT_UNPINNED_STEP_RE =
  /^\s*-\s*name:\s*(?:Checkout Code|Setup Node\.js Runtime|Restore Stryker Incremental Cache|Save Stryker Incremental Cache|Setup pnpm|Setup Bun|Setup Python Runtime|Setup Go Runtime|Setup Rust Toolchain|Install Rust Coverage Tool|Setup Java Runtime)\s*(?:\r?\n(?!\s*-\s)[^\r\n]*)*?\r?\n\s+uses:\s*[^\s#]+@(?![0-9a-f]{40}(?:\s|#|$))/m;

function isLegacySealitWorkflow(raw = '', repoRoot = null) {
  if (!raw.includes('sealit-engine.mjs') && !raw.includes('sdlc-engine.mjs')) return false;
  if (!raw.includes('sealit-engine.mjs')) return true;
  const iVerify = raw.indexOf('Verify Signed Stage 7 Gate Receipt');
  const installMarkers = [
    'Install Dependencies',
    'Clean Untrusted Stryker Cache',
    'Restore Stryker Incremental Cache',
    'Setup Python Runtime',
    'Setup Go Runtime',
    'Setup Rust Toolchain',
    'Setup Java Runtime'
  ];
  const installBeforeVerify = iVerify !== -1 && installMarkers.some((m) => {
    const idx = raw.indexOf(m);
    return idx !== -1 && idx < iVerify;
  });
  const consumerMissingTrustedGate = repoRoot && !isEngineOwnerRepo({ repoRoot }) && !raw.includes('TRUSTED_GATE_DIR=');
  return (
    !raw.includes('--branch "$GITHUB_HEAD_REF"') ||
    raw.includes('gate --strict') ||
    !raw.includes('git archive "origin/$BASE_REF"') ||
    /\bnode "\$ENGINE_BIN" verify --sha\b/.test(raw) ||
    !raw.includes('persist-credentials: false') ||
    !raw.includes('allowed_signers') ||
    raw.includes('uses: actions/checkout@v') ||
    raw.includes('uses: actions/setup-node@v') ||
    SEALIT_UNPINNED_STEP_RE.test(raw) ||
    raw.includes('Verify Env-Isolated Test Suite') ||
    raw.includes('sealit-trusted-verifier') ||
    (raw.includes('Restore Stryker Incremental Cache') && !raw.includes("hashFiles('package-lock.json'")) ||
    installBeforeVerify ||
    Boolean(consumerMissingTrustedGate)
  );
}

// Only the setup-node step's own `cache:` matters, and only when that manager's lockfile is missing (setup-node fails).
function setupNodeCacheIsBroken(raw = '', repoRoot = null) {
  const lines = raw.split('\n');
  const at = lines.findIndex((l) => l.includes('actions/setup-node@'));
  if (at === -1 || !repoRoot) return false;
  let start = at;
  while (start > 0 && !/^\s*- /.test(lines[start])) start--;
  const stepIndent = (/^(\s*)/.exec(lines[start]) || ['', ''])[1].length;
  let end = start + 1;
  while (end < lines.length && !(/^\s*- /.test(lines[end]) && /^(\s*)/.exec(lines[end])[1].length <= stepIndent)) end++;
  const declared = (/^\s+cache:\s*['"]?([\w-]+)['"]?\s*$/m.exec(lines.slice(start, end).join('\n')) || [])[1];
  const locks = NODE_CACHE_LOCKFILES[declared];
  return Boolean(locks) && !locks.some((f) => fileExists(path.resolve(repoRoot, f)));
}

export function workflowNeedsUpgrade(raw = '', repoRoot = null) {
  if (isLegacySealitWorkflow(raw, repoRoot)) return true;
  return (raw.includes('sealit-engine.mjs') || raw.includes('sdlc-engine.mjs')) && setupNodeCacheIsBroken(raw, repoRoot);
}

export function buildGitLabCIWorkflow({ repoRoot = '.', languages = null } = {}) {
  const absRoot = path.resolve(repoRoot);
  let repoCfg = null;
  try { const l = loadConfig(absRoot); repoCfg = l.exists ? l.config : null; } catch {}
  const isTrunk = repoCfg?.branching === 'trunk';
  const langSet = new Set(detectWorkflowLanguages(absRoot, languages));
  const pm = fileExists(path.join(absRoot, 'pnpm-lock.yaml'))
    ? 'pnpm'
    : fileExists(path.join(absRoot, 'yarn.lock'))
      ? 'yarn'
      : fileExists(path.join(absRoot, 'package-lock.json'))
        ? 'npm'
        : null;
  const apkPackages = ['git', 'openssh-client'];
  const polySteps = [];
  if (pm === 'pnpm') polySteps.push('corepack enable && pnpm install --frozen-lockfile');
  else if (pm === 'yarn') polySteps.push('corepack enable && yarn install --frozen-lockfile');
  else if (pm === 'npm') polySteps.push('npm ci --no-audit --no-fund');
  if (langSet.has('python')) {
    apkPackages.push('python3', 'py3-pip');
    polySteps.push('if [ -f "requirements.txt" ]; then python3 -m pip install --break-system-packages -r requirements.txt; fi');
    polySteps.push('if [ -f "pyproject.toml" ]; then python3 -m pip install --break-system-packages -e ".[dev]" || python3 -m pip install --break-system-packages -e .; fi');
  }
  if (langSet.has('go')) {
    apkPackages.push('go');
    polySteps.push('if [ -f "go.mod" ]; then go mod download; fi');
  }
  if (langSet.has('rust')) {
    apkPackages.push('rust', 'cargo', 'rust-clippy');
    polySteps.push('if ! command -v cargo-llvm-cov >/dev/null 2>&1; then cargo install cargo-llvm-cov --locked; fi');
    polySteps.push('if [ -f "Cargo.toml" ]; then cargo fetch; fi');
  }
  if (langSet.has('java')) {
    apkPackages.push('openjdk21-jdk', 'maven');
    polySteps.push('if [ -f "pom.xml" ]; then mvn -B dependency:go-offline; fi');
  }
  const extraGateSetup = polySteps.map((s) => `\n    - '${s.replace(/'/g, "'\\''")}'`).join('');
  return `stages:
  - verify
  - gate

sealit-verify:
  stage: verify
  image: node:22-alpine
  variables:
    GIT_DEPTH: "0"
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
  script:
    - apk add --no-cache git openssh-client
    - git fetch origin "+refs/heads/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME:refs/remotes/origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" "+refs/heads/develop:refs/remotes/origin/develop" || git fetch origin "+refs/heads/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME:refs/remotes/origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME"
    - git fetch --no-tags origin "+refs/notes/sealit:refs/notes/sealit" 2>/dev/null || true
    - |
      if [ -n "$CI_MERGE_REQUEST_SOURCE_PROJECT_ID" ] && [ "$CI_MERGE_REQUEST_SOURCE_PROJECT_ID" != "$CI_PROJECT_ID" ]; then
        echo "Fork merge request requires maintainer branch verification and a signed Stage 7 gate receipt (import locally with: sealit fork-pr --provider gitlab $CI_MERGE_REQUEST_IID)." >&2
        exit 1
      fi${isTrunk ? '' : `
      if { [ "$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" = "main" ] || [ "$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" = "master" ]; } && git show-ref --verify --quiet refs/remotes/origin/develop && [ "$CI_MERGE_REQUEST_SOURCE_BRANCH_NAME" != "develop" ]; then
        echo "Merge requests targeting $CI_MERGE_REQUEST_TARGET_BRANCH_NAME must originate from develop." >&2
        exit 1
      fi`}
      if [ -z "$SEALIT_RECEIPT_KEY" ] && ! git cat-file -e "origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME:.agent/allowed_signers" 2>/dev/null; then
        echo "Missing SEALIT_RECEIPT_KEY secret (and no .agent/allowed_signers on target branch)." >&2
        exit 1
      fi
      TRUSTED_DIR="$(mktemp -d)"
      trap 'rm -rf "$TRUSTED_DIR"' EXIT
      if git cat-file -e "origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME:.agent/scripts/sealit-engine.mjs" 2>/dev/null; then
        git archive "origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" .agent/scripts | tar -x -C "$TRUSTED_DIR"
        ENGINE_BIN="$TRUSTED_DIR/.agent/scripts/sealit-engine.mjs"
      else
        echo "Missing .agent/scripts/sealit-engine.mjs on origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME; refusing untrusted MR verification." >&2
        exit 1
      fi
      MR_SHA="\${CI_MERGE_REQUEST_SOURCE_BRANCH_SHA:-$CI_COMMIT_SHA}"
      if { [ "$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" = "main" ] || [ "$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" = "master" ]; } && [ "$CI_MERGE_REQUEST_SOURCE_BRANCH_NAME" = "develop" ]; then
        node "$ENGINE_BIN" guard verify --sha "$MR_SHA"
      else
        node "$ENGINE_BIN" guard verify --sha "$MR_SHA" --branch "$CI_MERGE_REQUEST_SOURCE_BRANCH_NAME"
      fi

sealit-gate:
  stage: gate
  needs:
    - job: sealit-verify
      optional: true
  image: node:22-alpine
  variables:
    GIT_DEPTH: "0"
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
    - if: '$CI_COMMIT_BRANCH == "main" || $CI_COMMIT_BRANCH == "master" || $CI_COMMIT_BRANCH == "develop"'
  script:
    - unset SEALIT_RECEIPT_KEY SDLC_RECEIPT_KEY
    - export SEALIT_RECEIPT_KEY="ci-dummy" SDLC_RECEIPT_KEY="ci-dummy"
    - |
      if [ "$CI_PIPELINE_SOURCE" = "merge_request_event" ] && [ -n "$CI_MERGE_REQUEST_SOURCE_PROJECT_ID" ] && [ "$CI_MERGE_REQUEST_SOURCE_PROJECT_ID" != "$CI_PROJECT_ID" ]; then
        echo "Fork merge request requires maintainer branch verification (sealit fork-pr --provider gitlab $CI_MERGE_REQUEST_IID)." >&2
        exit 1
      fi
    - apk add --no-cache ${apkPackages.join(' ')}${extraGateSetup}
    - |
      GATE_BIN=".agent/scripts/sealit-engine.mjs"
      if [ "$CI_PIPELINE_SOURCE" = "merge_request_event" ] && [ -n "$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" ]; then
        git fetch origin "+refs/heads/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME:refs/remotes/origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME"
        if git cat-file -e "origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME:.agent/scripts/sealit-engine.mjs" 2>/dev/null; then
          TRUSTED_GATE_DIR="$(mktemp -d)"
          trap 'rm -rf "$TRUSTED_GATE_DIR"' EXIT
          git archive "origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" .agent/scripts | tar -x -C "$TRUSTED_GATE_DIR"
          GATE_BIN="$TRUSTED_GATE_DIR/.agent/scripts/sealit-engine.mjs"
        else
          echo "Missing .agent/scripts/sealit-engine.mjs on origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME; refusing untrusted MR gate." >&2
          exit 1
        fi
      fi
      node "$GATE_BIN" config check
      node "$GATE_BIN" verify --chain-only
      node "$GATE_BIN" skill-audit
      node "$GATE_BIN" gate
`;
}

export function installCIWorkflow({ repoRoot = '.', force = false, upgradeLegacy = false, provider = 'github' } = {}) {
  const absRoot = path.resolve(repoRoot);
  const normProvider = String(provider || 'github').trim().toLowerCase();
  if (normProvider === 'gitlab') {
    const glPath = path.join(absRoot, '.gitlab-ci.yml');
    assertNoSymlinkAncestors(absRoot, path.dirname(glPath));
    const exists = fileExists(glPath);
    if (exists && !force) return { installed: false, upgraded: false, skipped: true, provider: 'gitlab', path: glPath };
    writeFileAtomic(glPath, buildGitLabCIWorkflow({ repoRoot }));
    return { installed: !exists, upgraded: exists, skipped: false, provider: 'gitlab', path: glPath };
  }
  if (normProvider !== 'github') {
    throw new Error(`Unsupported CI provider '${provider}'. Expected 'github' or 'gitlab'.`);
  }
  const wfPath = path.join(absRoot, '.github/workflows/sealit-quality-gate.yml');
  const legacyWfPath = path.join(absRoot, '.github/workflows/sdlc-quality-gate.yml');
  assertNoSymlinkAncestors(absRoot, path.dirname(wfPath));
  const exists = fileExists(wfPath);
  const legacyExists = !exists && fileExists(legacyWfPath);
  const activeWf = exists ? wfPath : legacyExists ? legacyWfPath : null;
  if (activeWf && !force && (!upgradeLegacy || !workflowNeedsUpgrade(readFileSafe(activeWf) || '', repoRoot))) {
    return { installed: false, upgraded: false, skipped: true, path: activeWf };
  }
  let config = null;
  try {
    ({ config } = loadConfig(repoRoot));
  } catch {
    config = null;
  }
  const content = buildQualityGateWorkflow({
    runsOn: config?.ci?.runsOn || DEFAULT_CI_RUNS_ON,
    checkName: config?.ci?.checkName || DEFAULT_QUALITY_GATE_CHECK,
    repoRoot
  });
  writeFileAtomic(wfPath, content);
  if (fileExists(legacyWfPath)) {
    try {
      fs.unlinkSync(legacyWfPath);
    } catch {}
  }
  return { installed: !exists && !legacyExists, upgraded: exists || legacyExists, skipped: false, path: wfPath };
}
