---
id: ADR-037
title: "Standalone OSS Hardening: Signed ADRs, Per-Record Audit Store, Stale-Branch Squash Verifier, Path Aliases, and SHA-Pinned Adoption"
scope: architectural
status: accepted
ticket: L-31
supersedes: [CAP-01, CAP-03, CAP-05, CAP-06]
files: [stryker.config.json, .github/workflows/cross-platform-tests.yml, .github/workflows/e2e-polyglot.yml, .github/workflows/release.yml, .github/workflows/sealit-quality-gate.yml, .archlens/policy.json, PRODUCT.md, docs/PRD.md, docs/SRS.md, docs/specs/cap-01-git-and-worktree-guard.md, docs/specs/cap-03-spec-adr-and-ring-alignment.md, docs/specs/cap-05-cryptographic-merge-receipts.md, docs/specs/cap-06-canonical-skills-and-installer.md]
createdAt: 2026-12-29T02:01:06.247Z
decidedBy: "@fmatar"
decidedAt: 2026-12-29T02:01:06.341Z
decisionReason: "Approved standalone OSS hardening plan across Phases 0-4"
decisionAlg: SSHSIG
decisionPrincipal: "@fmatar"
decisionKeyId: "e5d5d6bb23fb7629"
decisionSig: "LS0tLS1CRUdJTiBTU0ggU0lHTkFUVVJFLS0tLS0KVTFOSVUwbEhBQUFBQVFBQUFETUFBQUFMYzNOb0xXVmtNalUxTVRrQUFBQWd5eVh4OTVvODNlcTk3RTZuRG5RM0IvRForbwpZcGVhb2g1T1ZwQWpocDMxVUFBQUFPYzJWaGJHbDBMWEpsWTJWcGNIUUFBQUFBQUFBQUJuTm9ZVFV4TWdBQUFGTUFBQUFMCmMzTm9MV1ZrTWpVMU1Ua0FBQUJBVU92bXZrbXk2aXY2UDVjaEQ0NHQ0VGtJZTI0UWcwNFN1eW84YnNuSTh6bldFdzE2WTQKaXVHZWI2b3dkNGlPdENkTU13MWNCQzdkRFloZnN0MWRhQkJRPT0KLS0tLS1FTkQgU1NIIFNJR05BVFVSRS0tLS0t"
---

# ADR-037: Standalone OSS Hardening: Signed ADRs, Per-Record Audit Store, Stale-Branch Squash Verifier, Path Aliases, and SHA-Pinned Adoption

- **Scope**: `architectural`
- **Status**: `accepted`
- **Linked Ticket**: `L-31`
- **Supersedes / Modifies**: `CAP-01, CAP-03, CAP-05, CAP-06`
- **Governed Files**: `stryker.config.json, .github/workflows/cross-platform-tests.yml, .github/workflows/e2e-polyglot.yml, .github/workflows/release.yml, .github/workflows/sealit-quality-gate.yml, .archlens/policy.json, PRODUCT.md, docs/PRD.md, docs/SRS.md, docs/specs/cap-01-git-and-worktree-guard.md, docs/specs/cap-03-spec-adr-and-ring-alignment.md, docs/specs/cap-05-cryptographic-merge-receipts.md, docs/specs/cap-06-canonical-skills-and-installer.md`

## 1. Context & Spec Drift Trigger
Empirical server-merge testing (hooks disabled, no custom merge drivers) confirmed that single-file docs/AUDIT_CHAIN.jsonl, sequential ADR-NNN allocation with automatic PRODUCT.md rewriting, strict:true branch protection, and exact-tree squash checks forced O(N^2) re-gates across parallel branches, while unsigned ADR status frontmatter, HMAC-by-default init, unresolved tsconfig path aliases, and tag-pinned CI actions left standalone gaps.

## 2. Decision
1) Expand kernel from 16 to 19 modules (<=850 LOC each) by adding Ring 1 lib/signing.mjs, Ring 2 lib/adopt.mjs, and Ring 3 lib/cli-format.mjs. 2) Enforce checked format versions (O2), SSHSIG-by-default init with hardware sk-* key doctor advisories (O5), and domain-separated SSHSIG/HMAC-SHA256 signatures on ADR decisions (O6). 3) Store audit events as immutable per-record files under docs/audit/records/YYYY/MM/<id>.json with audit migrate EPOCH_CHECKPOINT freezing for legacy ledgers (O1), embed baseSha + treeDelta in v0.2.0 receipts for stale-branch single-parent squash verification even after PR branch deletion (O13), default sealit protect strict to false (O3), and allocate collision-free ADR-YYYYMMDD-hex6 IDs with on-demand adr index --write and base-tip collision detection (O4). 4) Resolve tsconfig/jsconfig paths and baseUrl aliases in checkArchRings (H1), report skipped (no JS/TS sources) when filesChecked===0 (H2), and exempt empty starter policies on initial bootstrap (H3). 5) Add sealit fork-pr (O7), sealit upgrade with pre-filled pending architectural ADR (U1), first-adoption signed ADR-001 seeding (U2), and 40-char commit-SHA GitHub Action pins plus polyglot GitLab CI toolchain setup (O10).

## 3. Consequences & Reversal Criteria
Parallel sealed branches merge via server --no-ff and --squash in any order with zero conflicts and zero re-gates; agents cannot forge ADR approvals by editing status:accepted; fmatar/sealit retains unfrozen docs/AUDIT_CHAIN.jsonl until this engine merges to develop so origin/develop pre-install CI verifies cleanly.
