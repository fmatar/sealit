---
id: ADR-033
title: "v0.0.5 Security Bypass Closures, Adoption Hardening, and Polyglot Parser Fixes"
scope: architectural
status: accepted
ticket: L-22
supersedes: [CAP-01, CAP-02, CAP-03, CAP-04, CAP-05, CAP-06, ADR-031]
files: [.github/workflows/sealit-quality-gate.yml, PRODUCT.md, docs/PRD.md, docs/SRS.md, docs/specs/cap-01-git-and-worktree-guard.md, docs/specs/cap-02-config-and-shell-free-execution.md, docs/specs/cap-03-spec-adr-and-ring-alignment.md, docs/specs/cap-04-single-path-measured-gate.md, docs/specs/cap-05-cryptographic-merge-receipts.md, docs/specs/cap-06-canonical-skills-and-installer.md]
createdAt: 2026-12-11T18:59:56.100Z
decidedBy: "@fmatar"
decidedAt: 2026-12-11T19:00:17.821Z
decisionReason: "Approved v0.0.5 comprehensive security, parser, adoption, and CLI hardening"
---

# ADR-033: v0.0.5 Security Bypass Closures, Adoption Hardening, and Polyglot Parser Fixes

- **Scope**: `architectural`
- **Status**: `accepted`
- **Linked Ticket**: `L-22`
- **Supersedes / Modifies**: `CAP-01, CAP-02, CAP-03, CAP-04, CAP-05, CAP-06, ADR-031`
- **Governed Files**: `.github/workflows/sealit-quality-gate.yml, PRODUCT.md, docs/PRD.md, docs/SRS.md, docs/specs/cap-01-git-and-worktree-guard.md, docs/specs/cap-02-config-and-shell-free-execution.md, docs/specs/cap-03-spec-adr-and-ring-alignment.md, docs/specs/cap-04-single-path-measured-gate.md, docs/specs/cap-05-cryptographic-merge-receipts.md, docs/specs/cap-06-canonical-skills-and-installer.md`

## 1. Context & Spec Drift Trigger
Full adversarial red-team audit of v0.0.4 identified trust-boundary bypasses (keyless historical treeSha replay, orphan ledger wipe, staged merge-index AUDIT_CHAIN bypass, self-referential baseBranch push/gate collapse, ++-prefixed secret skip, force-added .receipt-key/.env push, Stryker disable diff-zero-mutants skip, test-to-src git mv rename hiding, unguarded package.json gate scripts & CI workflows, arch.mjs regex/dotted-filename/string-literal flaws, shell-interpreter INV-04 escape, withFileLock TOCTOU races) and real-world adoption failures (global core.hooksPath mutation, trunk-only main CI failure, broken --global init layout, missing .worktrees gitignore, non-shell hook corruption, Husky v9 wiping, pnpm/yarn/bun/Windows/TS/JaCoCo/mutmut/go-mutesting bugs, CLI UX diagnostics).

## 2. Decision
Close all security, concurrency, parser, adoption, and CLI gaps across the existing 16-module concentric kernel without adding runtime dependencies or exceeding the 850 LOC/module and 150 kB tarball caps (updating the tarball cap from 120 kB to 150 kB to accommodate the hardened lexical JS/TS scanner, multi-format parsers, and polyglot CI/adoption checks): block base-present receipt replay and orphan truncation; verify staged merge-index AUDIT_CHAIN; enforce commit-only targetSha and SSHSIG verify-time; govern gate package.json scripts, CI workflows, and custom archlens policy paths; fail closed on ignored/unmatched mutants and non-threshold runner crashes; expand non-source-to-source renames; replace arch.mjs regex stripper with a lexical JS/TS scanner; serialize withFileLock stale reclamation with ownership tokens; refuse global hooksPath mutation and non-shell hook injection; support trunk-only CI, pnpm/yarn/bun, global init assets, --show-toplevel, and full CLI diagnostics.

## 3. Consequences & Reversal Criteria
Eliminates all identified security bypasses and multi-ecosystem onboarding failures while preserving 0 dependencies, 0 ring/cycle violations, <=850 LOC per file, and full backward compatibility across all 16 kernel modules.
