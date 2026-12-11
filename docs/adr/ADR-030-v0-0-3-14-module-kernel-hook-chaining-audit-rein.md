---
id: ADR-030
title: "v0.0.3 14-Module Kernel, Hook Chaining, Audit Reindex, Polyglot Mutation & CI, and SSHSIG Dogfooding"
scope: architectural
status: accepted
ticket: L-20
supersedes: [CAP-01, CAP-02, CAP-04, CAP-05, CAP-06, ADR-028]
files: [.agent/allowed_signers, .archlens/policy.json, PRODUCT.md, docs/PRD.md, docs/SRS.md, docs/specs/cap-01-git-and-worktree-guard.md, docs/specs/cap-02-config-and-shell-free-execution.md, docs/specs/cap-04-single-path-measured-gate.md, docs/specs/cap-05-cryptographic-merge-receipts.md, docs/specs/cap-06-canonical-skills-and-installer.md, stryker.config.json]
createdAt: 2026-12-11T02:53:18.621Z
decidedBy: "@fmatar"
decidedAt: 2026-12-11T02:54:32.292Z
decisionReason: "Approved v0.0.3 14-module kernel, hook chaining, audit reindex/merge-driver, polyglot mutation/XML/CI, SSHSIG allowed_signers, and checkName rename"
---

# ADR-030: v0.0.3 14-Module Kernel, Hook Chaining, Audit Reindex, Polyglot Mutation & CI, and SSHSIG Dogfooding

- **Scope**: `architectural`
- **Status**: `accepted`
- **Linked Ticket**: `L-20`
- **Supersedes / Modifies**: `CAP-01, CAP-02, CAP-04, CAP-05, CAP-06, ADR-028`
- **Governed Files**: `.agent/allowed_signers, .archlens/policy.json, PRODUCT.md, docs/PRD.md, docs/SRS.md, docs/specs/cap-01-git-and-worktree-guard.md, docs/specs/cap-02-config-and-shell-free-execution.md, docs/specs/cap-04-single-path-measured-gate.md, docs/specs/cap-05-cryptographic-merge-receipts.md, docs/specs/cap-06-canonical-skills-and-installer.md, stryker.config.json`

## 1. Context & Spec Drift Trigger
Independent post-v0.0.2 evaluation identified four adoption and maintainability gaps: 6 of 10 kernel modules within 25 LOC of the 850 LOC cap, Git hook installation overwriting pre-existing Husky/Lefthook hooks, linear docs/AUDIT_CHAIN.jsonl merge conflicts across concurrent PRs, non-Stryker mutation runners lacking diff-hunk filtering and XML attribute-order resilience, Node-only generated CI workflows for polyglot repos, and fmatar/sealit still dogfooding shared HMAC instead of OpenSSH SSHSIG.

## 2. Decision
Expand the zero-dependency concentric kernel from 10 to 14 modules by extracting stack.mjs (Ring 0), ledger.mjs (Ring 1), hooks.mjs (Ring 2), and workflow.mjs (Ring 2) with 100% re-export backward compatibility; adopt marker-delimited # SEALIT-HOOK:START/END chaining with POSIX stdin preservation for pre-push; add deterministic sealit audit reindex and 3-way sealit audit merge-driver with merge-base ancestor checks; extend diff-scoped mutation filtering, stable mutant exemptions, and quote/order-agnostic XML parsing to PITest, cargo-mutants, and go-mutesting; generate polyglot CI setup steps strictly after pre-install receipt verification; default Rust coverage to cargo llvm-cov; commit .agent/allowed_signers for @fmatar; and rename the dogfood CI checkName to Sealit Quality Gate & Merge Receipt Verification.

## 3. Consequences & Reversal Criteria
Provides generous LOC headroom across all 14 modules with 0 ring or cycle violations, enables drop-in Husky/Lefthook coexistence and conflict-free concurrent-PR ledger workflows while preserving cryptographic receipt signatures, brings polyglot mutation and CI closer to JS/TS parity, and transitions fmatar/sealit to asymmetric OpenSSH SSHSIG after this PR merges to develop. Reversible within existing module re-export seams.
