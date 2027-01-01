---
id: ADR-20270101-d56b0d
title: "Off-tree merge receipts in refs/notes/sealit and squash/rebase continuity across EPOCH_CHECKPOINT"
scope: contract
status: accepted
ticket: L-39
supersedes: []
files: [docs/specs/cap-05-cryptographic-merge-receipts.md]
createdAt: 2027-01-01T05:11:25.687Z
decidedBy: "@fmatar"
decidedAt: 2027-01-01T05:11:55.220Z
decisionReason: "Approved per Phase 2 plan Workstream 3 (D1 off-tree notes & squash/rebase continuity)."
decisionAlg: SSHSIG
decisionPrincipal: "@fmatar"
decisionKeyId: "e5d5d6bb23fb7629"
decisionSig: "LS0tLS1CRUdJTiBTU0ggU0lHTkFUVVJFLS0tLS0KVTFOSVUwbEhBQUFBQVFBQUFETUFBQUFMYzNOb0xXVmtNalUxTVRrQUFBQWd5eVh4OTVvODNlcTk3RTZuRG5RM0IvRForbwpZcGVhb2g1T1ZwQWpocDMxVUFBQUFPYzJWaGJHbDBMWEpsWTJWcGNIUUFBQUFBQUFBQUJuTm9ZVFV4TWdBQUFGTUFBQUFMCmMzTm9MV1ZrTWpVMU1Ua0FBQUJBdXdBZFBkckJlb2lGNXNjWEhNTHc2RTJ4azduSllmYnhSZHZCUTZZSXU3OFZoVklWL2cKNzJXTkI5Ry9neVFpdWRKaEJvUVU3NGNvaHBGbmhtWi9takJnPT0KLS0tLS1FTkQgU1NIIFNJR05BVFVSRS0tLS0t"
---

# ADR-20270101-d56b0d: Off-tree merge receipts in refs/notes/sealit and squash/rebase continuity across EPOCH_CHECKPOINT

- **Scope**: `contract`
- **Status**: `accepted`
- **Linked Ticket**: `L-39`
- **Supersedes / Modifies**: `None`
- **Governed Files**: `docs/specs/cap-05-cryptographic-merge-receipts.md`

## 1. Context & Spec Drift Trigger
Implementing D1 from ADR-20261231-c98050 (Phase 2, v0.4.0). Committed receipt files require an extra 'seal Stage 7 receipt' commit on every PR, and verifySingleParentCleanSquash omitted { repoRoot, commitRef } when calling extendsLedgerStrict across EPOCH_CHECKPOINT migrations. Options compared: (A) store local v0.2.0 receipt records in refs/notes/sealit (synced on pre-push and fetched in CI) while verifyGateReceipt accepts refs/notes/sealit, committed records/JSONL, and attestation JSON simultaneously, and forward { repoRoot, commitRef } through squash and linear rebase verification; vs (B) external API storage.

## 2. Decision
Choose Option A: support refs/notes/sealit as first-class off-tree receipt storage (default for newly initialized Level 3 configs, opt-in via receipts.storage='notes' or --notes on existing repos), unify verification across refs/notes/sealit, docs/audit/records/, legacy docs/AUDIT_CHAIN.jsonl, and attestation files, and pass { repoRoot, commitRef } through preservesLedgerRecords across merge, squash, and linear multi-commit rebase topologies.

## 3. Consequences & Reversal Criteria
New Level 3 repos keep git log free of audit-only commits; existing committed-record and JSONL repos verify unchanged for full backward compatibility; squash, merge, and rebase all pass across fresh, stale, and EPOCH_CHECKPOINT-migrated ledgers.
