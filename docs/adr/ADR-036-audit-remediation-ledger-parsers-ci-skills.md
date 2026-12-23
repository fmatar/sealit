---
id: ADR-036
title: "Audit Remediation: Locked Checkpoints, Fail-Closed LCOV, Recursive Workspaces, Atomic Review & Hardened Windows CI"
scope: architectural
status: accepted
ticket: L-26
supersedes: []
files: [.github/workflows/cross-platform-tests.yml, docs/specs/cap-02-config-and-shell-free-execution.md, docs/specs/cap-04-single-path-measured-gate.md, docs/specs/cap-05-cryptographic-merge-receipts.md, docs/specs/cap-06-canonical-skills-and-installer.md, PRODUCT.md]
createdAt: 2026-12-22T22:30:00.000Z
decidedBy: "@fmatar"
decidedAt: 2026-12-22T22:35:17.312Z
decisionReason: "Approved audit remediation"
---

# ADR-036: Audit Remediation: Locked Checkpoints, Fail-Closed LCOV, Recursive Workspaces, Atomic Review & Hardened Windows CI

- **Scope**: `architectural`
- **Status**: `accepted`
- **Linked Ticket**: `L-26`
- **Supersedes / Modifies**: `None`
- **Governed Files**: `.github/workflows/cross-platform-tests.yml, docs/specs/cap-02-config-and-shell-free-execution.md, docs/specs/cap-04-single-path-measured-gate.md, docs/specs/cap-05-cryptographic-merge-receipts.md, docs/specs/cap-06-canonical-skills-and-installer.md, PRODUCT.md`

## 1. Context & Spec Drift Trigger
An end-to-end audit of `@sealit/cli` v0.1.0 and its 6 canonical skills identified 13 findings: a lock-ordering race and nested-checkpoint continuity bug in `ledger.mjs`, empty `lcov.info` passing as `100%`, single-level `**` workspace glob expansion, non-atomic `peerReview` persistence on failed receipt issuance, silent 32 kB truncation in `review plan`, unused `SDLC_*` aliases, duplicate Ring 0/1/2 helpers, `go-mutesting` exemptions / `mutmut` diff-scope transparency, standalone-mode skill and README drift, and `continue-on-error` masking Windows CI failures.

## 2. Decision
Remediate all 13 findings in 6 bottom-up passes across Ring 0 (`io.mjs`, `stack.mjs`, `config.mjs`), Ring 1 (`session.mjs`, `arch.mjs`, `ledger.mjs`, `parsers.mjs`, `receipt.mjs`, `drift.mjs`), Ring 2 (`guard.mjs`, `install.mjs`), canonical skills, docs/specs, and `.github/workflows/cross-platform-tests.yml` (removing `continue-on-error` on `windows-latest`). Remove unused `SDLC_GITIGNORE_ENTRIES` and `CLAUDE_SDLC_ALLOW_RULES` exports from `install.mjs`.

## 3. Consequences & Reversal Criteria
Closes concurrent-append data loss, empty-report false passes, nested monorepo discovery gaps, stale approval state, and masked Windows failures while keeping the exact 16-file kernel (`<= 850` LOC/file), zero runtime dependencies, and zero Archlens violations. Revisit only if Windows CI exhibits runner-specific flakiness requiring targeted test remediation rather than silently ignoring failures, or if an external caller requires restoring the removed `SDLC_*` aliases.
