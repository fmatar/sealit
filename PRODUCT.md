# Product Constitution: Sealit (`sealit`)

> **Single Source of Truth (`PRODUCT.md`)**
> Governed by **`sealit` (`sealit-spec` & `sealit-adr` · [sealit.dev](https://sealit.dev))**.
> Any architectural, dependency, schema, or contract change requires an accepted **ADR (`docs/adr/ADR-00X.md`)**.

---

## 1. Product Vision
Open-source Alignment and Proof Kernel for AI coding agents (`Antigravity`, `Claude Code`, `Cursor`, `Codex`, `GitHub Copilot`). Enforces mechanical specification and cryptographically signed ADR alignment, Concentric Clean Architecture ring boundaries (`.archlens/policy.json`, including `tsconfig`/`jsconfig` path alias resolution), measured diff test coverage and mutation kill thresholds (`.agent/sealit-config.json`), and conflict-free per-record `SSHSIG` / `HMAC-SHA256` cryptographic merge receipts (`docs/audit/records/YYYY/MM/` and legacy `docs/AUDIT_CHAIN.jsonl`) with zero runtime dependencies.

---

## 2. Hard Domain & System Invariants (`INV-XX`)
- **INV-01**: At Level 3 (`proof`), zero direct commits, merges, or pushes to protected branches (`main` in `trunk` mode; `main` and `develop` in `gitflow` mode). New repositories default to `trunk` (`feature -> main`); when `branching: "gitflow"` is active (or `develop` exists without `branching: "trunk"`), feature/fix/chore PRs target `develop` and PRs targeting `main` originate exclusively from `develop`.
- **INV-02**: At Level 3 (`proof`), code changes require an active Sealit session (`.agent/.sealit-session.json`) and single-path measured verification (`sealit gate`) meeting the diff coverage, diff mutation, architecture ring, and review requirements configured in `.agent/sealit-config.json`. Lower adoption levels (`0=check`, `1=agent`, `2=drift`) never block local commits or require an active session.
- **INV-03**: At Level 2+ (`drift` and `proof`), mutations to `PRODUCT.md`, `docs/PRD.md`, `docs/SRS.md`, `docs/specs/*.md`, `.archlens/policy.json`, structural dependency manifests, schemas, API contracts, or lowering `level` require a cryptographically signed `accepted` ADR in `docs/adr/ADR-*.md` (`sealit adr decide`).
- **INV-04**: Across all levels (`0..3`), configured lint, build, test, coverage, and mutation commands execute via `execFileSync` argument arrays (`parseCommandArgv` / `runConfiguredCommand`) with zero shell string interpolation.

---

## 3. Product Capabilities & Spec Traceability Matrix (`CAP-XX`)

| Capability ID | Capability Title | Functional Spec | Depends On | Status |
| :--- | :--- | :--- | :--- | :--- |
| CAP-01 | Git Flow, Linked-Worktree Hygiene & 4-Layer Guard | `docs/specs/cap-01-git-and-worktree-guard.md` | None | `ACTIVE (v0.4.0)` |
| CAP-02 | Schema-Validated Configuration & Shell-Free Execution | `docs/specs/cap-02-config-and-shell-free-execution.md` | None | `ACTIVE (v0.4.0)` |
| CAP-03 | Spec, ADR & Concentric Ring Alignment | `docs/specs/cap-03-spec-adr-and-ring-alignment.md` | CAP-01, CAP-02 | `ACTIVE (ADR-037)` |
| CAP-04 | Single-Path Measured Quality Gate (Coverage, Mutation & Secret Scan) | `docs/specs/cap-04-single-path-measured-gate.md` | CAP-01, CAP-02, CAP-03 | `ACTIVE (v0.4.0)` |
| CAP-05 | Cryptographic SSHSIG / HMAC-SHA256 Merge Receipts & Audit Chain | `docs/specs/cap-05-cryptographic-merge-receipts.md` | CAP-01, CAP-03, CAP-04 | `ACTIVE (v0.4.0)` |
| CAP-06 | Canonical 6-Skill Suite, Symlink-Safe Multi-Agent Installer & Doctor | `docs/specs/cap-06-canonical-skills-and-installer.md` | CAP-01, CAP-02, CAP-05 | `ACTIVE (v0.4.0)` |

---

## 4. Merge & Release Governance Rules
- **Zero-Bypass Merge Rule**: At Level 3 (`proof`), code merges into protected branches (`main` or `develop`, across `--no-ff` merges, single-parent squash merges, and linear rebase merges) require a versioned, signed `SSHSIG` or `HMAC-SHA256` Merge Receipt stored in `refs/notes/sealit`, `docs/audit/records/YYYY/MM/` (or legacy `docs/AUDIT_CHAIN.jsonl`), or a verified attestation (`sealit verify` / `sealit guard verify`). Pure `docs-only` diffs passing drift and secret checks merge without a receipt by default unless `receipts.requireForDocsOnly: true` is configured.
- **Cryptographic Alignment Binding**: Every Stage 7 merge receipt binds `version`, `headSha`, `baseSha`, `treeSha`, `treeDelta`, `specHash`, `adrHashes`, measured `diffCoverage`, measured `mutationScore`, and reviewer sign-off.

---

## 5. Architectural Decision Log Index (`ADR-XXX`)
<!-- ADR_INDEX_START -->
| ADR ID | Title | Scope | Status | Ticket | Supersedes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| ADR-019 | v0.1.0 Alignment and Proof Kernel Simplification | `technical` | `accepted` | 190 | CAP-01, CAP-02, CAP-03, CAP-04, CAP-05, CAP-06, CAP-07, CAP-08, CAP-09, CAP-10, CAP-11 |
| ADR-020 | Commit-Object Gate Engine via Git Plumbing | `architectural` | `accepted` | L-4 | CAP-01, CAP-03, CAP-04 |
| ADR-021 | Monotonic Effective Gate Policy & Stable Mutant-Identity Exemptions | `architectural` | `accepted` | L-5 | CAP-02, CAP-03, CAP-04 |
| ADR-022 | Enriched 6-Skill Kernel, Dual-Format ADRs & Pointer Review Plan | `architectural` | `accepted` | L-8 | CAP-01, CAP-03, CAP-04, CAP-06 |
| ADR-023 | First adoption passes the gate | `technical` | `accepted` | L-10 | CAP-04, CAP-06 |
| ADR-024 | Two-track skill installation | `architectural` | `accepted` | L-11 | CAP-06 |
| ADR-026 | Rebrand to sealit (sealit.dev) and reset version baseline to 0.0.1 | `architectural` | `accepted` | L-13 | CAP-01, CAP-02, CAP-03, CAP-04, CAP-05, CAP-06, ADR-024 |
| ADR-027 | Adopt @sealit/cli scoped npm package name | `product` | `accepted` | L-17 | CAP-04, CAP-06, ADR-026 |
| ADR-028 | v0.0.2 Fast Cycle, Dual-Mode SSHSIG, 10-Module Kernel & Polyglot Diff Coverage | `architectural` | `accepted` | L-18 | CAP-02, CAP-03, CAP-04, CAP-05, CAP-06, ADR-019 |
| ADR-030 | v0.0.3 14-Module Kernel, Hook Chaining, Audit Reindex, Polyglot Mutation & CI, and SSHSIG Dogfooding | `architectural` | `accepted` | L-20 | CAP-01, CAP-02, CAP-04, CAP-05, CAP-06, ADR-028 |
| ADR-031 | v0.0.4 Historical SSHSIG Trust Anchor, Tamper-Safe Stryker CI Cache, and 16-Module Kernel | `architectural` | `accepted` | L-21 | CAP-01, CAP-02, CAP-03, CAP-05, CAP-06, ADR-030 |
| ADR-033 | v0.0.5 Security Bypass Closures, Adoption Hardening, and Polyglot Parser Fixes | `architectural` | `accepted` | L-22 | CAP-01, CAP-02, CAP-03, CAP-04, CAP-05, CAP-06, ADR-031 |
| ADR-034 | Harden CI Receipt Verifier Isolation and Remove Untrusted PR Fallback | `architectural` | `accepted` | L-24 | None |
| ADR-035 | Multi-OS CI Matrix, SSHSIG Init, Monorepo Discovery, Parallel Mutation Shards, GitLab CI, and Audit Checkpoints | `architectural` | `accepted` | L-25 | None |
| ADR-036 | Audit Remediation: Locked Checkpoints, Fail-Closed LCOV, Recursive Workspaces, Atomic Review & Hardened Windows CI | `architectural` | `accepted` | L-26 | None |
| ADR-037 | Standalone OSS Hardening: Signed ADRs, Per-Record Audit Store, Stale-Branch Squash Verifier, Path Aliases, and SHA-Pinned Adoption | `architectural` | `accepted` | L-31 | CAP-01, CAP-03, CAP-05, CAP-06 |
| ADR-20261231-1baff8 | sealit check command: zero-config diff coverage and mutation contract | `contract` | `accepted` | L-37 | None |
| ADR-20261231-463d17 | Phase 1 v0.3.0 engine implementation, plain-language CLI display, and sealit-action execution model | `architectural` | `accepted` | L-37 | None |
| ADR-20261231-52d9c4 | v0.2.1 Supply-Chain Remediation, Lockfile-Hashed Stryker CI Cache, Docs Release Dispatch, and Per-Record Audit Migration | `architectural` | `accepted` | L-34 | CAP-04, CAP-05 |
| ADR-20261231-c98050 | Adoption ladder: lead with sealit check and make branch guards and signed receipts a Level 3 opt-in | `product` | `accepted` | L-36 | None |
| ADR-20261231-dc46d3 | Kernel boundary: keep the 19-file zero-dependency engine fixed and ship companions as separate packages | `architectural` | `accepted` | L-36 | None |
| ADR-20270101-575a7b | Level-dependent governance, trunk-by-default branching, and optional docs-only merge receipts | `product` | `accepted` | L-39 | None |
| ADR-20270101-718fd8 | Dogfood fmatar/sealit-action Sticky PR Check Workflow | `architectural` | `accepted` | L-38 | None |
| ADR-20270101-77816e | Phase 2 v0.4.0 kernel implementation and content-tree-bound CI gate cache reuse | `architectural` | `accepted` | L-39 | None |
| ADR-20270101-d56b0d | Off-tree merge receipts in refs/notes/sealit and squash/rebase continuity across EPOCH_CHECKPOINT | `contract` | `accepted` | L-39 | None |
<!-- ADR_INDEX_END -->
