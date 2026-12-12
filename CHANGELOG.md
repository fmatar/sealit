# Changelog

All notable changes to `sealit` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.0.6] - 2026-12-11

### Fixed
- **Receipt & Base-Branch Binding**: Recorded `baseSha` in `lastGate`, invalidated `lastGate` when `beginSession` changes `baseBranch`, rejected `--base` pointing at current `HEAD` on feature branches, blocked `'docs-only'` `lastGate.mode` from overriding non-doc diffs in `issueGateReceipt`, and bound `baseBranch` into signed Stage 7 receipts so receipts issued against an arbitrary `--base` cannot clear PRs targeting `develop`/`main`.
- **TypeScript Type-Alias Diff Coverage**: Treated `(export )?type Foo = ...` aliases as non-executable in `isExecutableSourceLine` so pure TypeScript type files no longer fail diff coverage at `0.0%`.
- **Concurrent `AUDIT_CHAIN.jsonl` Merge Ordering**: Updated `mergeAuditChainFiles` to preserve `theirs` prefix when back-merging `develop`/`main`/`master` into a feature branch (and allowed `reindexAuditChain` to re-order complete non-truncated ledgers onto base).
- **Windows Direct `npm` & Drive-Letter Handling**: Resolved bundled `node_modules/npm/bin/npm-cli.js` beside `process.execPath` when `npm_execpath` is unset, prevented `pnpm.cjs` from matching `npm_execpath`, and made `assertNoSymlinkAncestors` drive-letter case-insensitive on `win32`.
- **Multiline YAML `files:` in `decideADR`**: Preserved multiline `- file` block lists in ADR frontmatter and cleanly stripped continuation list lines when replacing `files:` without corrupting `status:`.
- **Faster Stryker Mutation Runs**: Sorted `mutantRun` tests fastest-first and capped secondary fallback coverage per mutant to the fastest 2 covering secondary tests in `stryker-node-runner.mjs`.

## [0.0.5] - 2026-12-11

### Security
- **Receipt Replay, Orphan Continuity, Staged Merge Index & First-PR SSHSIG Hardening (`receipt.mjs`, `guard.mjs`, `ledger.mjs`, `ADR-033`)**: Blocked keyless historical `treeSha` replay of receipts already present in `baseChain`; rejected orphan branches truncating base audit history; verified staged merge index `docs/AUDIT_CHAIN.jsonl` during `pre-merge-commit`; stopped trusting untrusted PR `.agent/allowed_signers` on verification against an existing base; canonicalized `targetSha` strictly as `^{commit}` (blocking raw tree OIDs); added `-O verify-time` for `SSHSIG` key rotation; hardened `verifyAuditChain` against symlinks and JSON `null` lines.
- **Gate, Drift, Secret Scan, `INV-04` & `arch.mjs` Bypass Closures (`config.mjs`, `drift.mjs`, `arch.mjs`, `measure.mjs`, `parsers.mjs`, `io.mjs`, `git.mjs`)**: Added `GATE_POLICY_DRIFT` for mutated `package.json` gate scripts and CI workflows; required `scope: architectural` for `ARCHITECTURE_POLICY_DRIFT` and custom `archlens.policyPath`; blocked `// Stryker disable all` and unmatched polyglot mutants from skipping via `diff-zero-mutants`; expanded test/doc-to-src `git mv` promotions to full-file coverage/mutation scope; fixed `scanDiffSecrets` skipping `++`-prefixed lines and force-added `.agent/.receipt-key`/`.env`; restricted `PURE_DOC_ALLOW_RE` so root `SECURITY.mjs`/`LICENSE.js` cannot classify as `docs-only`; rejected self-referential `begin --base` and case-insensitive `Develop`/`Main` bypasses; rejected shell interpreters (`sh`/`bash`/`cmd`/`powershell`) in `parseCommandArgv`; replaced `arch.mjs` regex comment-stripper with a lexical JS/TS scanner fixing `/[/*]/`, dotted filenames, `.jsx`, string-literal false positives, and ES2022 exports; fixed `withFileLock` TOCTOU races and dangling-symlink DoS.

### Fixed
- **Real-World Adoption & Polyglot Reliability (`hooks.mjs`, `workflow.mjs`, `stack.mjs`, `install.mjs`, `parsers.mjs`, `sealit-engine.mjs`)**: Refused mutating global `core.hooksPath` outside the repo or inlining bash into non-shell hooks; chained Husky v9 into tracked `.husky/`; gated CI `Enforce Branch Flow Policy` on `origin/develop` (unblocking trunk-only `main`/`master` repos) and added `pnpm`/`yarn`/`bun`/`llvm-tools-preview`/`jacoco:prepare-agent` CI & stack support; fixed `--global` install `PACKAGE_ROOT` and bundled `skills/` + `templates/`; added `.worktrees/` to `.gitignore`; scoped `PLG1` plugin audit strictly to Sealit; fixed JaCoCo/Cobertura self-closing XML tags, TypeScript `.d.ts`/`export interface` & comment-only diff coverage fairness, `go-mutesting`/`mutmut` parsing, OpenAPI YAML apostrophes, multi-line ADR YAML lists, `origin/develop -> main` merge guard, `--show-toplevel` subdir resolution, TTY `--json` prompts, flag value preservation, `formatCLIResult` diagnostics, and non-truncating `process.exitCode`.

## [0.0.4] - 2026-12-11

### Fixed
- **Historical & Already-Merged `SSHSIG` Trust Anchor (`receipt.mjs`, `guard.mjs`, `git.mjs`, `ADR-031`)**: Fixed `resolveReceiptTrustContext` so verifying an already-merged historical or protected-branch commit (`mergeBase === targetSha`, or protected-branch history when no explicit `baseBranch` or CI target branch env var via `readCiTargetBranch()` is present) anchors `.agent/allowed_signers` and ledger comparison at `targetSha^1` instead of future `origin/main` or the currently checked-out branch's base, while keeping receipt issuance (`forIssuance: true`), local `verifyMergeGuard` merges (`baseBranch: currentTarget`), multi-CI PR/MR target branches, and post-adoption commits strictly anchored against their target base (`SSHSIG` mandatory, HMAC downgrade blocked).

### Added
- **Tamper-Safe Stryker Incremental CI Caching (`workflow.mjs`, `measure.mjs`, `.github/workflows/release.yml`)**: When Stryker mutation testing is configured, `buildQualityGateWorkflow` now wipes untrusted workspace caches (`Clean Untrusted Stryker Cache`) and emits read-only `actions/cache/restore@v4` strictly after `Verify Signed Stage 7 Gate Receipt` and `Install Dependencies`, and push-only `actions/cache/save@v4` strictly on `push` to `develop`/`main` after the gate passes, while `measureModuleMutation` refuses git-tracked or symlinked `reports/stryker*-incremental.json` files to prevent PR cache poisoning.
- **First Live `SSHSIG`-Signed PR & Release Verification**: Verified end-to-end OpenSSH `SSHSIG` signing (`ssh-keygen -Y sign`/`verify`) against `.agent/allowed_signers` on `fmatar/sealit` local hooks and CI runner.

### Changed
- **16-Module Concentric Kernel (`io.mjs`, `arch.mjs`)**: Extracted Ring 0 zero-git I/O, lockfile, `.env`, and shell-free argv helpers into `.agent/scripts/lib/io.mjs` (bringing `git.mjs` from 847 → 594 LOC) and Ring 1 concentric ring/cycle verification into `.agent/scripts/lib/arch.mjs` (bringing `drift.mjs` from 838 → 558 LOC) with full backward-compatible re-exports and zero ring or cycle violations.

## [0.0.3] - 2026-12-10

### Added
- **Git Hook Chaining & `core.hooksPath` Coexistence (`hooks.mjs`, `ADR-030`)**: `installHooks` now injects and updates marker-delimited `# SEALIT-HOOK:START/END` blocks without overwriting pre-existing Husky, Lefthook, or custom user hooks; `inspectHooks` and `doctor` verify the managed block's SHA-256 digest while reporting chained hooks.
- **Concurrent-PR Audit Chain Reindex & 3-Way Git Merge Driver (`ledger.mjs`)**: Added `sealit audit reindex [--base <branch>] [--write]` and `sealit audit merge-driver <base> <ours> <theirs>` to deterministically re-link branch-local records onto an updated base `docs/AUDIT_CHAIN.jsonl` while preserving `SSHSIG` / `HMAC-SHA256` receipt signatures and failing closed on corruption or history truncation.
- **Polyglot Diff-Scoped Mutation & Polyglot CI Generation (`parsers.mjs`, `measure.mjs`, `workflow.mjs`)**: Extended diff-hunk range filtering and stable mutant identity exemptions beyond Stryker to PITest (`mutations.xml`), `cargo-mutants` (`outcomes.json`), and `go-mutesting` (`go-mutesting.txt`); hardened XML attribute parsing to be quote- and order-agnostic; upgraded `buildQualityGateWorkflow` to emit Python, Go, Rust, and Java toolchain setup steps strictly after pre-install Stage 7 receipt verification.
- **Dogfood OpenSSH `SSHSIG` & Clean Check Name**: Added `.agent/allowed_signers` for `@fmatar` on `fmatar/sealit`, surfaced `SSHSIG` status cleanly in `sealit doctor`, and renamed the dogfood CI check to `"Sealit Quality Gate & Merge Receipt Verification"`.

### Changed
- **14-Module Concentric Kernel (`stack.mjs`, `ledger.mjs`, `hooks.mjs`, `workflow.mjs`)**: Extracted 4 focused modules with full re-export backward compatibility so all 14 runtime files sit cleanly within the `<= 850` LOC cap with zero ring or cycle violations.
- **Portable Rust Coverage Default & Docs Polish**: Switched `detectStack` Rust coverage default to `cargo llvm-cov --lcov --output-path coverage/lcov.info`, updated `GLOSSARY.md` and `buildRulesBlock()` for the 14-module kernel and dual-mode `SSHSIG` / `HMAC-SHA256`, and clarified the first-adoption ADR step in `README.md`.

## [0.0.2] - 2026-11-26

### Added
- **Dual-Mode Native OpenSSH `SSHSIG` Signing (`ADR-028`)**: Committing `.agent/allowed_signers` on the base branch switches Stage 7 receipts to asymmetric `ssh-keygen -Y` (`SSHSIG`) signatures verified strictly against `baseCommit:.agent/allowed_signers` (blocking HMAC downgrade and PR-injected keys, and binding `reviewer` to the verified principal), while repositories without `.agent/allowed_signers` remain 100% backward-compatible with `HMAC-SHA256`.
- **Polyglot Per-Line Diff Coverage (`parsers.mjs`)**: Added changed-hunk per-line hit parsing for Cobertura XML (`coverage.xml`), JaCoCo XML (`jacoco.xml`), and Go `cover.out`, failing closed when numeric `diffCoverage` encounters summary-only reports (`coverage-summary.json`, `jacoco.csv`) on modified source files.
- **Explicit ADR `files:` Trigger Binding**: `adr create` and `adr decide` auto-populate `files: [...]` frontmatter (with `--files` override and blanket `*`/`**` glob rejection); `checkSpecDrift` requires every drift trigger to be covered by an accepted ADR (and `scope: architectural` for `GATE_POLICY_DRIFT`, `SPEC_DELETED`, and `ADR_MUTATION`).
- **Atomic Stage 7 Sealing (`--commit`)**: Added `--commit` to `review record --verdict approve` and `receipt` to sign, commit `docs/AUDIT_CHAIN.jsonl` through the normal `pre-commit` hook, run `verify`, and emit `prBody` in one command.
- **10-Module Concentric Kernel (`session.mjs`, `parsers.mjs`)**: Extracted Ring 1 `session.mjs` and `parsers.mjs` (`<= 850` LOC per file, zero runtime dependencies) and added `CLAUDE_SEALIT_DENY_RULES` accidental-edit protection for `.agent/.receipt-key` and `.agent/.sealit-session.json`.

### Changed
- **3–5× Faster Local & CI Cycles**: Parallelized the hostile bypass matrix across OS-isolated worker suites (`bypass-corpus.test.mjs`, `bypass-matrix-git.test.mjs`, `bypass-matrix-policy.test.mjs`, `bypass-matrix-config.test.mjs`), sharded `stryker-runner.test.mjs` parity workers, folded env-isolated CI tests into a single `gate --no-cache` pass, decoupled `gate --no-cache` from Stryker `--force` (now `--force-mutation` / `mutation --force`), deduplicated `git` spawns in `runGate`, and replaced `withFileLock` busy-spin with `Atomics.wait`.
- **Hardened Consumer CI & Release Security**: Consumer CI workflows freshly extract `origin/$BASE_REF`'s trusted engine after `npm ci` to execute `config check`, `verify --chain-only`, `skill-audit`, and `gate --no-cache` on PRs, omit the `fmatar/sealit` self-hosted runner guard, and default `DEFAULT_QUALITY_GATE_CHECK` to `"Sealit Quality Gate & Merge Receipt Verification"`; `release.yml` verifies Stage 7 receipts before `npm ci`, drops persisted checkout credentials, and publishes with `--provenance`.
- **Smarter JS/TS Stack Discovery & Cache Integrity**: `detectStack` detects `vitest` (+ coverage), `jest`, `c8`, lockfile package managers, and `tests/`/`test/`/`__tests__`/`src/` test roots; `computeTreeHash` hashes `KERNEL_DIGEST` and effective `modulePolicy` under `withFileLock`; `isEngineOwnerRepo` checks manifest + engine marker files.

## [0.0.1] - 2026-11-23

### Added
- **Initial `sealit` Release (`https://sealit.dev`, `ADR-026`, `ADR-027`)**: Unified scoped package (`@sealit/cli`), repository (`fmatar/sealit`), CLI (`sealit` / `.agent/scripts/sealit-engine.mjs`), Claude Code plugin (`.claude-plugin/plugin.json`), and 6 canonical skills (`sealit`, `sealit-spec`, `sealit-adr`, `sealit-tdd`, `sealit-gate`, `sealit-flow`) on a clean `0.0.1` Semantic Versioning baseline.
- **8-Module Alignment + Proof Kernel**: Zero-dependency Node.js (`>= 22.0.0`) Concentric Clean Architecture runtime (`git.mjs`, `config.mjs`, `receipt.mjs`, `drift.mjs`, `measure.mjs`, `guard.mjs`, `install.mjs`, `sealit-engine.mjs`) enforcing 4-Layer Git Flow guards (`INV-01`), commit-object git plumbing (`Git >= 2.38`), monotonic gate floors, and shell-free `execFileSync` command execution (`INV-04`).
- **Two-Track Multi-Agent Installation**: Supports standalone skill provisioning via `npx skills add fmatar/sealit` alongside full Proof Kernel repository scaffolding via `npx --yes github:fmatar/sealit init` across Antigravity, Claude Code, Cursor, Codex, and GitHub Copilot.
- **Polyglot Measured Gate & Stage 7 Cryptographic Merge Receipts**: Parses LCOV, Jest/Vitest, JaCoCo, Cobertura, Go cover, Stryker, PITest, `mutmut`, `cargo-mutants`, and `go-mutesting` reports, runs orthogonal 2-axis cold review (`sealit review plan`), and signs `HEAD`-bound HMAC-SHA256 receipts into `docs/AUDIT_CHAIN.jsonl`.
