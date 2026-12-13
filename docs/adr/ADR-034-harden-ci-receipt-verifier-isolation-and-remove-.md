---
id: ADR-034
title: "Harden CI Receipt Verifier Isolation and Remove Untrusted PR Fallback"
scope: architectural
status: accepted
ticket: L-24
supersedes: []
files: [.github/workflows/sealit-quality-gate.yml]
createdAt: 2026-12-12T04:12:02.111Z
decidedBy: "@fmatar"
decidedAt: 2026-12-12T04:12:45.323Z
decisionReason: "Approved workflow verifier isolation fix for Bug 3"
---

# ADR-034: Harden CI Receipt Verifier Isolation and Remove Untrusted PR Fallback

- **Scope**: `architectural`
- **Status**: `accepted`
- **Linked Ticket**: `L-24`
- **Supersedes / Modifies**: `None`
- **Governed Files**: `.github/workflows/sealit-quality-gate.yml`

## 1. Context & Spec Drift Trigger
The CI Verify Signed Stage 7 Gate Receipt step previously fell back to executing PR-controlled .agent/scripts/sealit-engine.mjs with SEALIT_RECEIPT_KEY in env when origin/BASE_REF lacked the engine, and extracted the trusted verifier into a shared fixed temp path.

## 2. Decision
Extract the trusted base-branch verifier into an isolated mktemp -d directory cleaned via an EXIT trap, and fail closed if origin/BASE_REF lacks sealit-engine.mjs/sdlc-engine.mjs instead of executing untrusted PR code with SEALIT_RECEIPT_KEY.

## 3. Consequences & Reversal Criteria
Eliminates secret exfiltration risk during initial PR verification and prevents concurrent runner temp-directory races.
