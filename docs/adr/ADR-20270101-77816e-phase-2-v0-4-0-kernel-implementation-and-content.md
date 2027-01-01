---
id: ADR-20270101-77816e
title: "Phase 2 v0.4.0 kernel implementation and content-tree-bound CI gate cache reuse"
scope: architectural
status: accepted
ticket: L-39
supersedes: []
files: [docs/specs/cap-04-single-path-measured-gate.md, .github/workflows/sealit-quality-gate.yml, .github/workflows/release.yml, .claude-plugin/plugin.json, package.json, package-lock.json]
createdAt: 2027-01-01T05:11:25.766Z
decidedBy: "@fmatar"
decidedAt: 2027-01-01T05:11:55.380Z
decisionReason: "Approved per Phase 2 plan Workstream 3 (<3m content-tree CI gate cache reuse)."
decisionAlg: SSHSIG
decisionPrincipal: "@fmatar"
decisionKeyId: "e5d5d6bb23fb7629"
decisionSig: "LS0tLS1CRUdJTiBTU0ggU0lHTkFUVVJFLS0tLS0KVTFOSVUwbEhBQUFBQVFBQUFETUFBQUFMYzNOb0xXVmtNalUxTVRrQUFBQWd5eVh4OTVvODNlcTk3RTZuRG5RM0IvRForbwpZcGVhb2g1T1ZwQWpocDMxVUFBQUFPYzJWaGJHbDBMWEpsWTJWcGNIUUFBQUFBQUFBQUJuTm9ZVFV4TWdBQUFGTUFBQUFMCmMzTm9MV1ZrTWpVMU1Ua0FBQUJBWEhPblFoVUNaT3BXOUR1U0VDWnFJZm1pbi9PcCtYcUVTNGowTElxaWV1TVluak9wY2oKeDdSdnYxMk9ZU0tzN01jV1k4SHhMMEVqRGI4dkdaZ3FCWUR3PT0KLS0tLS1FTkQgU1NIIFNJR05BVFVSRS0tLS0t"
---

# ADR-20270101-77816e: Phase 2 v0.4.0 kernel implementation and content-tree-bound CI gate cache reuse

- **Scope**: `architectural`
- **Status**: `accepted`
- **Linked Ticket**: `L-39`
- **Supersedes / Modifies**: `None`
- **Governed Files**: `docs/specs/cap-04-single-path-measured-gate.md, .github/workflows/sealit-quality-gate.yml, .github/workflows/release.yml, .claude-plugin/plugin.json, package.json, package-lock.json`

## 1. Context & Spec Drift Trigger
Implementing ADR-20261231-dc46d3 and Phase 2 CI speed target (p50 < 3 min). computeTreeHash previously hashed headSha and baseSha commit IDs rather than content tree hashes, causing 100% gate-cache misses after audit receipt commits, merge commits, and develop -> main release PRs while keeping the kernel strictly at 19 zero-dependency files <= 850 LOC. Options compared: (A) key computeTreeHash on (KERNEL_DIGEST, Node major, modulePolicy, baseTreeSha, treeSha), reject git-tracked gate-cache.json, and restore/save gate-cache.json alongside Stryker incremental caches in CI; vs (B) skipping gate runs on merge commits.

## 2. Decision
Choose Option A: key gate-cache.json strictly on content trees (baseTreeSha, treeSha) + KERNEL_DIGEST + effective modulePolicy, fail closed if .agent/.cache/gate-cache.json is git-tracked, scrub untrusted workspace caches before CI cache restore, save/restore caches across PR and protected-branch runs, and keep all 19 runtime files <= 850 LOC with zero runtime dependencies.

## 3. Consequences & Reversal Criteria
Audit-only commits, merge commits, and develop -> main promotions reuse verified module measurements in seconds while any code, base-tree, policy, or engine change invalidates the cache deterministically.
