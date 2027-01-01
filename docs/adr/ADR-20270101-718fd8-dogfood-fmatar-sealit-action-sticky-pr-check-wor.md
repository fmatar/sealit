---
id: ADR-20270101-718fd8
title: "Dogfood fmatar/sealit-action Sticky PR Check Workflow"
scope: architectural
status: accepted
ticket: L-38
supersedes: []
files: [.github/workflows/sealit-check.yml, PRODUCT.md]
createdAt: 2027-01-01T01:43:42.164Z
decidedBy: "@fmatar"
decidedAt: 2027-01-01T01:44:04.555Z
decisionReason: "Approved per Phase 1 plan §1.2: dogfood SHA-pinned fmatar/sealit-action on fmatar/sealit pull requests."
decisionAlg: SSHSIG
decisionPrincipal: "@fmatar"
decisionKeyId: "e5d5d6bb23fb7629"
decisionSig: "LS0tLS1CRUdJTiBTU0ggU0lHTkFUVVJFLS0tLS0KVTFOSVUwbEhBQUFBQVFBQUFETUFBQUFMYzNOb0xXVmtNalUxTVRrQUFBQWd5eVh4OTVvODNlcTk3RTZuRG5RM0IvRForbwpZcGVhb2g1T1ZwQWpocDMxVUFBQUFPYzJWaGJHbDBMWEpsWTJWcGNIUUFBQUFBQUFBQUJuTm9ZVFV4TWdBQUFGTUFBQUFMCmMzTm9MV1ZrTWpVMU1Ua0FBQUJBUzBldU1xdmdIZDY5NENzcUYzK1BpM2FwYzF4MlNGTDB1NE5WVnkvN2s4SnZxcVl4NGcKa2xETVVoVWVIUFdNMDJ0OUllNHVSS2tqTTBlVzlkWURqc0FBPT0KLS0tLS1FTkQgU1NIIFNJR05BVFVSRS0tLS0t"
---

# ADR-20270101-718fd8: Dogfood fmatar/sealit-action Sticky PR Check Workflow

- **Scope**: `architectural`
- **Status**: `accepted`
- **Linked Ticket**: `L-38`
- **Supersedes / Modifies**: `None`
- **Governed Files**: `.github/workflows/sealit-check.yml, PRODUCT.md`

## 1. Context & Spec Drift Trigger
Phase 1 (v0.3.0) introduces fmatar/sealit-action as the Level 0 zero-config PR check companion action. Dogfooding fmatar/sealit-action on fmatar/sealit pull requests validates sticky PR comments, sanitized child test environments, and step summaries in real CI while sealit-quality-gate.yml enforces the repository's 52% mutation score and pre-install merge receipt checks. Options compared: (A) standalone .github/workflows/sealit-check.yml pinned to fmatar/sealit-action's 40-char commit SHA with fail-on: none and --ignore-scripts install vs (B) embedding sticky PR comments inside sealit-quality-gate.yml.

## 2. Decision
Choose Option A: add .github/workflows/sealit-check.yml pinned by 40-char SHA to fmatar/sealit-action (e1558ce8460a1065689cfc4f9cf109f42838e9b1, v1.0.0) on same-repo pull_request events targeting main and develop, installing devDependencies with npm ci --ignore-scripts and running fail-on: none so surviving changed-line mutants appear on a sticky PR comment alongside sealit-quality-gate.yml.

## 3. Consequences & Reversal Criteria
Every pull request on fmatar/sealit exercises fmatar/sealit-action end-to-end and surfaces surviving changed-line mutants directly on the PR timeline; reversible by removing .github/workflows/sealit-check.yml.
