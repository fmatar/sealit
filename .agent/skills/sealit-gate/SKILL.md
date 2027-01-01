---
name: sealit-gate
description: "Use when running two independent reviews (spec and security) on a branch or PR, executing sealit gate, signing an SSHSIG or HMAC-SHA256 merge receipt, or generating PR evidence."
---

# Two Independent Reviews, Single Gate & Signed Merge Receipt (`sealit-gate`)

## When to use / When NOT to use
- **Use when** auditing a branch diff with two independent reviews (spec and security), executing `sealit gate`, signing the `HEAD`-bound merge receipt in `docs/audit/records/`, and generating structured PR proof.
- **Not for** writing initial feature slices (use `sealit-tdd` or `sealit-flow`).

## Engine check
Check for `.agent/sealit-config.json` first. Without it, **stop**: `sealit gate`, merge receipts, and `sealit verify` require the Sealit engine—never simulate or claim a passed gate or receipt without it, and offer `/sealit check` (zero-config check) or `/sealit init`.

## Why Two Independent Reviews
`sealit review plan` emits two independent subagent briefs backed by repo context pointers (`PRODUCT.md`, `docs/specs/*`, `docs/adr/*`, `GLOSSARY.md`, `CONTRIBUTING.md`, session ticket):
1. **Spec Fidelity & Peer Reviewer**: Checks missing/partial spec requirements, unrequested scope creep, and public-seam TDD quality.
2. **Architecture & Security Reviewer**: Checks layer rules (including `.archlens/policy.json` when present), fail-closed security, shell-free argv execution, documented repo standards, and deep-module vs. Fowler code-smell heuristics (`Feature Envy`, `Shotgun Surgery`, `Divergent Change`, `Primitive Obsession`, `Speculative Generality`).

Run both reviewers in parallel with fresh contexts and **keep their findings separate** so clean code style never masks a spec miss (and vice versa). Hard standard/layer/security/spec breaches are blockers; code smells are judgement calls for targeted refactoring.

## Steps

1. **Build & Dispatch the Two-Axis Review Plan**:
   ```bash
   node .agent/scripts/sealit-engine.mjs review plan --json
   ```
   - In `docs-only` mode: run `sealit gate --no-cache` and `sealit receipt --docs-only --commit`.
   - In `code` mode: spawn two isolated read-only subagents (your harness's subagent tool, e.g. Claude Code's `Task`) in parallel for `reviewPlan.reviewers`, instructing each to return `verdict: approve | request-changes`, `blockers: []`, and `notes`. If `reviewPlan.diffTruncated` is `true`, tell both subagents to inspect the omitted `modifiedFiles` directly via `git diff` before returning a verdict.

2. **Remediate Blockers & Commit Refactors Before Gating**:
   Fix every blocker (and any worthwhile smell refactors) with failing-first tests and **commit to clean `HEAD`** before running the gate, because merge receipts bind exact `headSha` and `treeSha`.

3. **Run Single-Path Gate, Sign & Commit Receipt Atomically, and Emit PR Proof**:
   ```bash
   node .agent/scripts/sealit-engine.mjs gate --no-cache

   # Atomically signs receipt, commits docs/AUDIT_CHAIN.jsonl through pre-commit,
   # runs `sealit verify`, and returns the PR proof body (`prBody`).
   # Use --commit only with --verdict approve (in SSHSIG repos, signer principal comes from .agent/allowed_signers):
   node .agent/scripts/sealit-engine.mjs review record \
     --verdict approve \
     --reviewer "@sealit-gate" \
     --peer-review "<spec_axis_notes>" \
     --arch-review "<arch_security_axis_notes>" \
     --commit
   ```
   - Repositories using per-record storage (`docs/audit/records/`) avoid concurrent PR audit conflicts; on legacy `docs/AUDIT_CHAIN.jsonl` repos, never hand-edit the JSONL (`audit reindex --base <branch> --write` only re-links local chain history before re-gating, while `audit migrate --write` transitions a migrated repo to `docs/audit/records/`).

## Confirm with user before
- Dismissing any security, architectural, or spec-fidelity blocker, or recording an approving merge receipt when required by repo policy.

## Done when
Both review axes report `0` blockers, `sealit gate --no-cache` exits `0`, a valid signed merge receipt (`GATE-RECEIPT-*`) is committed under `docs/audit/records/` (or legacy `docs/AUDIT_CHAIN.jsonl`), `sealit verify` exits `0`, and `sealit pr-body` summarizes proof and merge danger.
