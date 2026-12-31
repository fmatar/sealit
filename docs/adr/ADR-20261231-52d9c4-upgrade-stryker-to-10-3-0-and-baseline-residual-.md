---
id: ADR-20261231-52d9c4
title: "Upgrade Stryker to 10.3.0 and baseline residual SkillSpector supply-chain findings"
scope: technical
status: accepted
ticket: L-34
supersedes: []
files: [package.json, package-lock.json]
createdAt: 2026-12-31T04:09:40.629Z
decidedBy: "@fmatar"
decidedAt: 2026-12-31T05:21:19.659Z
decisionReason: "Approved: Stryker 10.3.0 exact pin and version-scoped SkillSpector baseline for residual dev-only advisories"
decisionAlg: SSHSIG
decisionPrincipal: "@fmatar"
decisionKeyId: "e5d5d6bb23fb7629"
decisionSig: "LS0tLS1CRUdJTiBTU0ggU0lHTkFUVVJFLS0tLS0KVTFOSVUwbEhBQUFBQVFBQUFETUFBQUFMYzNOb0xXVmtNalUxTVRrQUFBQWd5eVh4OTVvODNlcTk3RTZuRG5RM0IvRForbwpZcGVhb2g1T1ZwQWpocDMxVUFBQUFPYzJWaGJHbDBMWEpsWTJWcGNIUUFBQUFBQUFBQUJuTm9ZVFV4TWdBQUFGTUFBQUFMCmMzTm9MV1ZrTWpVMU1Ua0FBQUJBMWhaeXVlbjlOYUNqYW9QZW5jdlRYRDV4c29WVTVPdEhka1NFYkhNZTZtamhMVno0VkUKRUxHOUpQTHkvSTVTdXpLa2t1MEFnRUpqcGNNTkJOVTA2L0RBPT0KLS0tLS1FTkQgU1NIIFNJR05BVFVSRS0tLS0t"
---

# ADR-20261231-52d9c4: Upgrade Stryker to 10.3.0 and baseline residual SkillSpector supply-chain findings

- **Scope**: `technical`
- **Status**: `accepted`
- **Linked Ticket**: `L-34`
- **Supersedes / Modifies**: `None`
- **Governed Files**: `package.json, package-lock.json`

## 1. Context & Spec Drift Trigger
NVIDIA SkillSpector v2.14.0 static scan flagged dev-only transitive advisories under @stryker-mutator 9.6.1 (SC4: semver 7.7.4 CVE-2026-137201; glob 13.0.7 CVE-2026-162270/137196/162268; minimatch 10.2.6 CVE-2026-140006/118764), a caret range on @stryker-mutator/tap-runner (SC1), and the unpinned @sealit/cli standalone init/doctor fallback in the sealit skill (RP1). Options compared: (a) npm overrides forcing glob>=15.0.14 and minimatch>=11.0.8, rejected because both are outside the ranges Stryker declares (tap-runner glob ~13.0.0, core minimatch ~10.2.4, still true in 10.3.0) and risk breaking mutation testing; (b) pinning @sealit/cli@<version> in the skill, rejected because it adds a per-release edit, references an unpublished version on develop between bump and release, and requires changing the skill-audit RP1 regex; (c) upgrading Stryker and baselining the remainder, chosen.

## 2. Decision
Pin @stryker-mutator/core and @stryker-mutator/tap-runner to exact 10.3.0 (instrumenter now requires semver ~7.8.0, resolving 7.8.6 in-range; removes the caret range). Add a curated .skillspector-baseline.yaml with rules scoped to rule id, path, and exact name==version for glob 13.0.7 and minimatch 10.2.6, and to the @sealit/cli fallback in sealit/SKILL.md. Runtime dependencies stay empty.

## 3. Consequences & Reversal Criteria
No shipped-package change: @sealit/cli keeps zero runtime dependencies. The residual glob/minimatch advisories require attacker-controlled glob patterns, but Stryker only sees repo-owned config, so exposure is negligible. Version-scoped baseline rules stop matching automatically when the resolved versions change. Stryker 10 requires Node >=22, matching engines. Reversal: drop the SC4 baseline rules once Stryker accepts glob>=15.0.14 and minimatch>=11.0.8; revert to 9.6.1 if the custom sealit-node runner or mutation scores regress.
