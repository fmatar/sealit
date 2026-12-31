---
id: ADR-20261231-52d9c4
title: "v0.2.1 Supply-Chain Remediation, Lockfile-Hashed Stryker CI Cache, Docs Release Dispatch, and Per-Record Audit Migration"
scope: architectural
status: accepted
ticket: L-34
supersedes: [CAP-04, CAP-05]
files: [package.json, package-lock.json, stryker.config.json, .agent/scripts/lib/workflow.mjs, .agent/scripts/sealit-engine.mjs, .github/workflows/sealit-quality-gate.yml, .github/workflows/release.yml, PRODUCT.md]
createdAt: 2026-12-31T04:09:40.629Z
decidedBy: "@fmatar"
decidedAt: 2026-12-31T13:51:24.525Z
decisionReason: "Approved v0.2.1 supply-chain remediation, lockfile-hashed Stryker CI cache, docs release dispatch, and per-record audit migration"
decisionAlg: SSHSIG
decisionPrincipal: "@fmatar"
decisionKeyId: "e5d5d6bb23fb7629"
decisionSig: "LS0tLS1CRUdJTiBTU0ggU0lHTkFUVVJFLS0tLS0KVTFOSVUwbEhBQUFBQVFBQUFETUFBQUFMYzNOb0xXVmtNalUxTVRrQUFBQWd5eVh4OTVvODNlcTk3RTZuRG5RM0IvRForbwpZcGVhb2g1T1ZwQWpocDMxVUFBQUFPYzJWaGJHbDBMWEpsWTJWcGNIUUFBQUFBQUFBQUJuTm9ZVFV4TWdBQUFGTUFBQUFMCmMzTm9MV1ZrTWpVMU1Ua0FBQUJBUUJKT3BESVdCNnNtRGtyTGh1NU53MExhTFNxYTNLMXFtT3NzeE5VRlA2a0dNR1BVY0cKRE9STER0dHJ2L3hXSjF2V01VQ1VWcjhVandseHN5VE41VkFRPT0KLS0tLS1FTkQgU1NIIFNJR05BVFVSRS0tLS0t"
---

# ADR-20261231-52d9c4: v0.2.1 Supply-Chain Remediation, Lockfile-Hashed Stryker CI Cache, Docs Release Dispatch, and Per-Record Audit Migration

- **Scope**: `architectural`
- **Status**: `accepted`
- **Linked Ticket**: `L-34`
- **Supersedes / Modifies**: `CAP-04, CAP-05`
- **Governed Files**: `package.json, package-lock.json, stryker.config.json, .agent/scripts/lib/workflow.mjs, .agent/scripts/sealit-engine.mjs, .github/workflows/sealit-quality-gate.yml, .github/workflows/release.yml, PRODUCT.md`

## 1. Context & Spec Drift Trigger
1) NVIDIA SkillSpector v2.14.0 static scan flagged dev-only transitive advisories under `@stryker-mutator` 9.6.1 (`SC4`: `semver@7.7.4` `CVE-2026-137201`; `glob@13.0.7` `CVE-2026-162270`/`137196`/`162268`; `minimatch@10.2.6` `CVE-2026-140006`/`118764`), a caret range on `@stryker-mutator/tap-runner` (`SC1`), and the unpinned `@sealit/cli` standalone init/doctor fallback in `sealit/SKILL.md` (`RP1`). Furthermore, `@stryker-mutator/tap-runner` was only loaded in `stryker.config.json` for its `tap` options validation schema while `sealit-node` executed all tests in-process.
2) Two-axis review also identified that Stryker incremental CI cache keys in `workflow.mjs`, `sealit-quality-gate.yml`, and `release.yml` omitted a lockfile hash segment (allowing pre-upgrade caches to restore across major Stryker bumps), `release.yml` did not yet dispatch `sealit-release` rebuild events to `fmatar/sealit.dev`, and `fmatar/sealit` was ready to complete its deferred `ADR-037` dogfood migration from legacy `docs/AUDIT_CHAIN.jsonl` to per-record `docs/audit/records/` storage now that `v0.2.0` runs on `origin/develop` and `origin/main`.

## 2. Decision
1) Upgrade `@stryker-mutator/core` to exact `10.3.0` (resolving `semver@7.8.6` in-range), export `strykerValidationSchema` for `tap` options directly from `tests/helpers/stryker-node-runner.mjs`, and remove `@stryker-mutator/tap-runner` (eliminating `glob@13.0.7` and all 3 `glob` CVEs without `npm overrides`). Record an exact-advisory-scoped `.skillspector-baseline.yaml` for the residual dev-only `minimatch@10.2.6` advisories and the intentionally unpinned `@sealit/cli` standalone fallback.
2) Key generated and repository Stryker incremental CI caches in `workflow.mjs`, `sealit-quality-gate.yml`, and `release.yml` on `hashFiles('package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock*')` (with `workflowNeedsUpgrade` detection), and add an OIDC-isolated `sync-docs` job in `release.yml` that sends `repository_dispatch` (`sealit-release`) to `fmatar/sealit.dev` when `DOCS_DISPATCH_TOKEN` is configured.
3) Migrate `fmatar/sealit`'s own audit ledger to `docs/audit/records/` via `sealit audit migrate --write`, sync the `PRODUCT.md` ADR index, and cut `@sealit/cli` `v0.2.1`.

## 3. Consequences & Reversal Criteria
`@sealit/cli` retains zero runtime dependencies while dropping 10 dev packages (`@stryker-mutator/tap-runner`, `glob`, `tap-parser`). Note that Stryker 10's transitive Babel 8 packages declare Node `^22.18.0 || >=24.11.0` for contributors running mutation tests locally (documented in `CONTRIBUTING.md`; CI uses `lts/*` and `24`). Reversal: drop the remaining `minimatch==10.2.6` baseline rule once `@stryker-mutator/core` widens `minimatch` to `>=11.0.8`.
