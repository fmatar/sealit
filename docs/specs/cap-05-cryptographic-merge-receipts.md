# CAP-05: Cryptographic SSHSIG / HMAC-SHA256 Merge Receipts & Append-Only Audit Chain

- **Capability ID**: `CAP-05`
- **Governing Modules**: `.agent/scripts/lib/session.mjs` (Ring 1), `.agent/scripts/lib/ledger.mjs` (Ring 1), `.agent/scripts/lib/receipt.mjs` (Ring 1)
- **Enforced Invariants**: `INV-01`, `INV-02`, `INV-03`

## 1. Inputs
- Passing `session.lastGate` measurement bound to clean `HEAD` (`headSha` and `treeSha`), recorded `session.peerReview` approval, signing credential (asymmetric OpenSSH key via `SEALIT_SIGNING_KEY` / `git config user.signingkey` when `.agent/allowed_signers` is configured, or shared `HMAC-SHA256` key via `SEALIT_RECEIPT_KEY` / `SDLC_RECEIPT_KEY` / gitignored `0600` `.agent/.receipt-key`), and `docs/AUDIT_CHAIN.jsonl`.

## 2. Domain Rules
1. **Tamper-Evident Linear Hash Chain**: Every record in `docs/AUDIT_CHAIN.jsonl` links `previousHash` to `GENESIS` (`"0".repeat(64)`) through deterministic canonical JSON SHA-256 (`currentHash`), written under `Atomics.wait`-backed lockfile protection (`withFileLock`).
2. **Stage 7 Receipt Invariants & Atomic `--commit` Seal (`ADR-028`)**: `issueGateReceipt` refuses dirty working trees, non-matching `lastGate.headSha` or `lastGate.treeSha`, stale `specHash` or `adrHashes`, missing/rejected reviews, below-threshold coverage/mutation measurements, or git-tracked `.agent/.receipt-key` / `.env` files. Passing `--commit` to `review record --verdict approve` or `receipt` atomically stages and commits `docs/AUDIT_CHAIN.jsonl` through the normal `pre-commit` hook, verifies the new `HEAD` receipt, and returns `prBody`.
3. **Dual-Mode Asymmetric `SSHSIG`, Replay & Continuity Hardening (`ADR-028`, `ADR-031`, `ADR-033`)**: `verifyGateReceipt` validates the entire hash chain from `GENESIS` (rejecting symlinked ledgers and non-object JSON lines), canonicalizes `targetSha` strictly as a commit (`^{commit}`), rejects orphan commits when base history exists, blocks keyless historical `treeSha` replay of receipts already present in `baseChain`, never trusts untrusted PR `.agent/allowed_signers` when verifying against an existing base anchor, passes `-O verify-time` from `issuedAt` for `SSHSIG` key rotation longevity, and normalizes `origin/develop` / `master` branch refs across local hooks and CI. When verifying an already-merged historical commit (`mergeBase === targetSha`, or protected-branch history on `main`/`master`/`develop` when no explicit `baseBranch` or CI target branch env var from `readCiTargetBranch()` is present), `resolveReceiptTrustContext` anchors `.agent/allowed_signers` and ledger ancestor comparison at `targetSha^1`, while receipt issuance (`forIssuance: true`), explicit-base merges, and post-adoption commits strictly enforce `SSHSIG`.

4. **Concurrent-PR Audit Chain Reindex & 3-Way Git Merge Driver (`ADR-030`)**: `sealit audit reindex [--base <branch>] [--write]` and `sealit audit merge-driver <base> <ours> <theirs>` deterministically re-link branch-local records onto an updated base `docs/AUDIT_CHAIN.jsonl`, recomputing sequential `index`, `previousHash`, and `currentHash` while preserving `timestamp`, `event`, and signed `metadata` verbatim so existing `SSHSIG` / `HMAC-SHA256` receipt signatures remain valid, and failing closed on corrupted chains or truncated ancestor history.

## 3. Outputs & Acceptance Criteria
- `sealit review record --verdict approve --commit` issues, commits, and verifies a signed `STAGE_7_GATE_RECEIPT_SIGNED` record in `docs/AUDIT_CHAIN.jsonl`.
- `sealit verify` exits `0` on valid chain + valid `HEAD` receipt and exits `1` on any tampering, key mismatch, HMAC downgrade, or unverified commit.
