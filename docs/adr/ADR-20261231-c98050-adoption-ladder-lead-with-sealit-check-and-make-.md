---
id: ADR-20261231-c98050
title: "Adoption ladder: lead with sealit check and make branch guards and signed receipts a Level 3 opt-in"
scope: product
status: accepted
ticket: L-36
supersedes: []
files: [PRODUCT.md]
createdAt: 2026-12-31T18:45:13.494Z
decidedBy: "@fmatar"
decidedAt: 2026-12-31T18:52:57.194Z
decisionReason: "Approved adoption ladder (corrected invariant-to-level mapping, fail-closed level changes, no proof below Level 3)"
decisionAlg: SSHSIG
decisionPrincipal: "@fmatar"
decisionKeyId: "e5d5d6bb23fb7629"
decisionSig: "LS0tLS1CRUdJTiBTU0ggU0lHTkFUVVJFLS0tLS0KVTFOSVUwbEhBQUFBQVFBQUFETUFBQUFMYzNOb0xXVmtNalUxTVRrQUFBQWd5eVh4OTVvODNlcTk3RTZuRG5RM0IvRForbwpZcGVhb2g1T1ZwQWpocDMxVUFBQUFPYzJWaGJHbDBMWEpsWTJWcGNIUUFBQUFBQUFBQUJuTm9ZVFV4TWdBQUFGTUFBQUFMCmMzTm9MV1ZrTWpVMU1Ua0FBQUJBZVhUd0ljTHRMOVhvdU1QNFFyMGp4OWY1dUd5NjVrVFBCVEFoQXBKZ1pHNGN5ZHBVWkwKOUFGMjFNeUxON09XV0JCZXB6TnowOWNxY0tVbXZPRlF3UENRPT0KLS0tLS1FTkQgU1NIIFNJR05BVFVSRS0tLS0t"
---

# ADR-20261231-c98050: Adoption ladder: lead with sealit check and make branch guards and signed receipts a Level 3 opt-in

- **Scope**: `product`
- **Status**: `accepted`
- **Linked Ticket**: `L-36`
- **Supersedes / Modifies**: `None`
- **Governed Files**: `PRODUCT.md`

## 1. Context & Spec Drift Trigger
Baseline measured on 2026-12-31 (see docs/roadmap/04-adoption-ladder.md): sealit init adds 60 files (~12,700 lines) to a two-file repo; a one-line docs-only change took about 30 minutes, 13 steps and two PRs to reach main; CI adds roughly 3 minutes (docs-only) to 6 minutes (code) per PR, and a flaky Windows parity test forced a rerun. Adoption is about 1 public repo. Today INV-01 (no direct commits or pushes to protected branches), INV-02 (an active session plus a blocking measured gate and review), and signed receipts apply to every adopter at once, so the first experience is the full ceremony. Options compared: (a) keep all-or-nothing adoption and invest only in docs, rejected because the cost is structural, not explanatory; (b) split Sealit into unrelated products, rejected because it breaks one upgrade path and one verifier; (c) a single product with progressive levels that share one engine and one receipt format, chosen.

## 2. Decision
1) Lead with one outcome, catching AI-written tests that check nothing, delivered first as a no-config read-only sealit check command and a GitHub Action. 2) Define four adoption levels on one engine: Level 0 Check (PR comment on changed-line coverage and mutation), Level 1 Agent rules (skills and agent hooks, never blocks commits), Level 2 Drift guard (spec, dependency and contract changes need an approved ADR), Level 3 Proof (protected branches, sessions and human-signed receipts verified before CI installs dependencies). Invariants by level: INV-04 (configured commands run without a shell) applies at every level; INV-02's measured checks (diff coverage and diff mutation) run at every level but are advisory at Levels 0 to 2 (teams may still mark the check as required in their own CI), while INV-02's session requirement and its blocking gate apply at Level 3; INV-03 (signed ADR for spec, dependency and contract changes) applies from Level 2; INV-01 (protected branches) and signed receipts apply at Level 3 only. Levels 0 to 2 produce no receipt and no proof; only a Level 3 receipt verified by sealit verify is proof. 3) Changing the level fails closed: a missing level field means Level 3, lowering the level is an INV-03 change that needs a signed ADR, and CI on protected branches reads the effective level from the base branch, never from the pull request head. 4) New repositories default to trunk-based branching; the develop-to-main flow stays available as an option. 5) User-facing text uses plain names (for example merge receipt, layer rules, archived history) with permanent aliases; on-disk event names, JSON fields and receipt formats do not change. 6) Receipt storage moves off-tree (local signatures in git notes, CI-signed attestations on GitHub, committed files kept for offline hosts), to be specified in its own contract ADR. 7) Publish a reproducible agent benchmark (starting with two agents) and a per-PR caught report as evidence. Spec text in PRODUCT.md and docs/specs is updated by the implementing PRs, each under its own ADR that cites this one.

## 3. Consequences & Reversal Criteria
When levels are introduced, Level 3 keeps today's guarantees, receipt format and verifier, and existing adopters stay at Level 3 because a missing level means Level 3. Later changes to Level 3 behavior, such as merging docs-only changes without a receipt or trunk-by-default branching, each need their own ADR. Marketing and docs must state plainly what each level does and does not guarantee, so lower levels are not mistaken for proof. Adds configuration surface (a level field and init --level) and test matrix cost (install and uninstall per level). Reversal: if fewer than 10 percent of Level 0 users move to Level 1 or above within two minor releases of v0.4.0, revisit the ladder and consider shipping sealit check as an independent tool.
