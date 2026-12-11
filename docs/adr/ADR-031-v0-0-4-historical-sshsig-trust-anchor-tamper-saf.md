---
id: ADR-031
title: "v0.0.4 Historical SSHSIG Trust Anchor, Tamper-Safe Stryker CI Cache, and 16-Module Kernel"
scope: architectural
status: accepted
ticket: L-21
supersedes: [CAP-01, CAP-02, CAP-03, CAP-05, CAP-06, ADR-030]
files: [.archlens/policy.json, PRODUCT.md, docs/PRD.md, docs/SRS.md, docs/specs/cap-01-git-and-worktree-guard.md, docs/specs/cap-02-config-and-shell-free-execution.md, docs/specs/cap-03-spec-adr-and-ring-alignment.md, docs/specs/cap-05-cryptographic-merge-receipts.md, docs/specs/cap-06-canonical-skills-and-installer.md, stryker.config.json]
createdAt: 2026-12-11T17:13:48.492Z
decidedBy: "@fmatar"
decidedAt: 2026-12-11T17:26:14.477Z
decisionReason: "Approved v0.0.4 historical SSHSIG trust anchor, tamper-safe Stryker CI cache, and 16-module concentric kernel"
---

# ADR-031: v0.0.4 Historical SSHSIG Trust Anchor, Tamper-Safe Stryker CI Cache, and 16-Module Kernel

- **Scope**: `architectural`
- **Status**: `accepted`
- **Linked Ticket**: `L-21`
- **Supersedes / Modifies**: `CAP-01, CAP-02, CAP-03, CAP-05, CAP-06, ADR-030`
- **Governed Files**: `.archlens/policy.json, PRODUCT.md, docs/PRD.md, docs/SRS.md, docs/specs/cap-01-git-and-worktree-guard.md, docs/specs/cap-02-config-and-shell-free-execution.md, docs/specs/cap-03-spec-adr-and-ring-alignment.md, docs/specs/cap-05-cryptographic-merge-receipts.md, docs/specs/cap-06-canonical-skills-and-installer.md, stryker.config.json`

## 1. Context & Spec Drift Trigger
After v0.0.3 merged .agent/allowed_signers into main, verifying historical/already-merged commits on develop or main failed from feature branches when resolveReceiptTrustContext anchored at future baseTip instead of parentOfTarget. Meanwhile CI runs executed cold Stryker mutation passes on every PR, and git.mjs (847 LOC) and drift.mjs (838 LOC) sat within 3-12 LOC of the 850 LOC kernel ceiling.

## 2. Decision
1) Fix resolveReceiptTrustContext in receipt.mjs with explicit forIssuance, baseBranch forwarding from verifyMergeGuard, multi-CI readCiTargetBranch(), and protected/historical parent anchoring so already-merged commits remain verifiable while issuance and active PR/merge paths strictly enforce SSHSIG. 2) Add tamper-safe Stryker incremental CI caching (Clean Untrusted Stryker Cache + read-only actions/cache/restore@v4 strictly after receipt verification & install; push-only actions/cache/save@v4 on develop/main after gate passes) plus git-tracked/symlinked incremental cache refusal in measure.mjs. 3) Extract Ring 0 io.mjs from git.mjs (847->594 LOC) and Ring 1 arch.mjs from drift.mjs (838->558 LOC) for a 16-module concentric kernel with full backward-compatible re-exports.

## 3. Consequences & Reversal Criteria
Historical HMAC-SHA256 commits and already-merged release/develop commits verify deterministically from any branch while SSHSIG downgrade and signer-injection attacks remain blocked across local hooks and all CI providers; Stryker CI runs avoid cold mutation passes without PR cache poisoning; all 16 kernel modules sit cleanly under 850 LOC with 0 ring/cycle violations and a 116.1 kB tarball.
