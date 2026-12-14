---
id: ADR-035
title: "Multi-OS CI Matrix, SSHSIG Init, Monorepo Discovery, Parallel Mutation Shards, GitLab CI, and Audit Checkpoints"
scope: architectural
status: accepted
ticket: L-25
supersedes: []
files: [.github/workflows/cross-platform-tests.yml, .github/workflows/e2e-polyglot.yml, PRODUCT.md, docs/PRD.md]
createdAt: 2026-12-14T01:07:57.211Z
decidedBy: "@fmatar"
decidedAt: 2026-12-14T01:07:57.298Z
decisionReason: "Approved v0.1.0 roadmap tracks 1-3"
---

# ADR-035: Multi-OS CI Matrix, SSHSIG Init, Monorepo Discovery, Parallel Mutation Shards, GitLab CI, and Audit Checkpoints

- **Scope**: `architectural`
- **Status**: `accepted`
- **Linked Ticket**: `L-25`
- **Supersedes / Modifies**: `None`
- **Governed Files**: `.github/workflows/cross-platform-tests.yml, .github/workflows/e2e-polyglot.yml, PRODUCT.md, docs/PRD.md`

## 1. Context & Spec Drift Trigger
Strengthen Sealit across cross-platform reliability, first-adoption DX, monorepo support, multi-shard mutation speed, GitLab CI generation, real polyglot E2E validation, and long-term audit ledger scalability.

## 2. Decision
Add dedicated cross-platform (Ubuntu/macOS/Windows) and scheduled polyglot E2E GitHub Actions workflows, implement init --sshsig, workspace auto-discovery in stack.mjs, bounded parallel Stryker shard execution in measure.mjs, ci-workflow --provider gitlab in workflow.mjs, and verifiable EPOCH_CHECKPOINT archival in ledger.mjs/receipt.mjs.

## 3. Consequences & Reversal Criteria
Catches OS-specific regressions automatically on every PR, removes shared-secret friction for new adopters, accelerates multi-file Stryker runs, and bounds active AUDIT_CHAIN.jsonl size without sacrificing cryptographic history continuity.
