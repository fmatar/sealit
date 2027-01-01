---
id: ADR-20270101-575a7b
title: "Level-dependent governance, trunk-by-default branching, and optional docs-only merge receipts"
scope: product
status: accepted
ticket: L-39
supersedes: []
files: [PRODUCT.md, docs/specs/cap-01-git-and-worktree-guard.md, docs/specs/cap-02-config-and-shell-free-execution.md, docs/specs/cap-06-canonical-skills-and-installer.md, .agent/schemas/sealit-config.schema.json]
createdAt: 2027-01-01T05:11:25.604Z
decidedBy: "@fmatar"
decidedAt: 2027-01-01T05:11:55.045Z
decisionReason: "Approved per Phase 2 plan Workstreams 2 & 3."
decisionAlg: SSHSIG
decisionPrincipal: "@fmatar"
decisionKeyId: "e5d5d6bb23fb7629"
decisionSig: "LS0tLS1CRUdJTiBTU0ggU0lHTkFUVVJFLS0tLS0KVTFOSVUwbEhBQUFBQVFBQUFETUFBQUFMYzNOb0xXVmtNalUxTVRrQUFBQWd5eVh4OTVvODNlcTk3RTZuRG5RM0IvRForbwpZcGVhb2g1T1ZwQWpocDMxVUFBQUFPYzJWaGJHbDBMWEpsWTJWcGNIUUFBQUFBQUFBQUJuTm9ZVFV4TWdBQUFGTUFBQUFMCmMzTm9MV1ZrTWpVMU1Ua0FBQUJBRHVnR3JWTVdMRzhmdzhCSUltV1lKTUNFUG1HSmxMdjlJbGNDdGdKaXphdUNyb2c2ZGUKa3ZmWDZ3U3I4UHdSZXNPeFJ6Y201YU5UeHpvTGRmcE5maENBPT0KLS0tLS1FTkQgU1NIIFNJR05BVFVSRS0tLS0t"
---

# ADR-20270101-575a7b: Level-dependent governance, trunk-by-default branching, and optional docs-only merge receipts

- **Scope**: `product`
- **Status**: `accepted`
- **Linked Ticket**: `L-39`
- **Supersedes / Modifies**: `None`
- **Governed Files**: `PRODUCT.md, docs/specs/cap-01-git-and-worktree-guard.md, docs/specs/cap-02-config-and-shell-free-execution.md, docs/specs/cap-06-canonical-skills-and-installer.md, .agent/schemas/sealit-config.schema.json`

## 1. Context & Spec Drift Trigger
Implementing ADR-20261231-c98050 (Phase 2, v0.4.0). New adopters hit high ceremony when every repository starts with Level 3 branch locks, a two-branch develop -> main topology, and signed receipts for pure documentation edits. Options compared: (A) encode explicit level (0..3, default 3 when omitted in existing configs, default 1=agent for fresh sealit init), branching (trunk | gitflow, default trunk when no develop branch exists), and receipts.requireForDocsOnly (default false) in .agent/sealit-config.json with monotonic downgrade drift triggers; vs (B) separate standalone config files per level.

## 2. Decision
Choose Option A: add optional level (0..3), branching ('trunk' | 'gitflow'), and receipts ({ requireForDocsOnly, storage }) fields to sealit-config.schema.json; default fresh CLI init to Level 1 (agent) with Claude Code Stop/PreToolUse hooks and Cursor rules that never block commits; default new repos without develop to trunk branching; allow pure docs-only diffs passing drift and secret scans to merge without a signed receipt when receipts.requireForDocsOnly is false; and flag level/policy downgrades as GATE_POLICY_DRIFT.

## 3. Consequences & Reversal Criteria
Existing configs without level/branching remain Level 3 and gitflow-compatible when develop exists; new adopters get one-PR trunk merges, zero-ceremony docs updates, and clean step-up/uninstall across Levels 0-3.
