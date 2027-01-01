---
id: ADR-20261231-1baff8
title: "sealit check command: zero-config diff coverage and mutation contract"
scope: contract
status: accepted
ticket: L-37
supersedes: []
files: [docs/specs/cap-04-single-path-measured-gate.md, PRODUCT.md]
createdAt: 2026-12-31T22:55:43.286Z
decidedBy: "@fmatar"
decidedAt: 2026-12-31T22:56:16.920Z
decisionReason: "Approved Phase 1 sealit check CLI and JSON/Markdown contract per approved appeal plan"
decisionAlg: SSHSIG
decisionPrincipal: "@fmatar"
decisionKeyId: "e5d5d6bb23fb7629"
decisionSig: "LS0tLS1CRUdJTiBTU0ggU0lHTkFUVVJFLS0tLS0KVTFOSVUwbEhBQUFBQVFBQUFETUFBQUFMYzNOb0xXVmtNalUxTVRrQUFBQWd5eVh4OTVvODNlcTk3RTZuRG5RM0IvRForbwpZcGVhb2g1T1ZwQWpocDMxVUFBQUFPYzJWaGJHbDBMWEpsWTJWcGNIUUFBQUFBQUFBQUJuTm9ZVFV4TWdBQUFGTUFBQUFMCmMzTm9MV1ZrTWpVMU1Ua0FBQUJBYklzeE1EazFaNnBoZWtJQXJQM0NXcHZXcU8rNWs0bXlrdWZ2clgxdnVCSEFTUHFRU0YKMWFRWjJGVVhGdjROZ0xIWVRBTUZLZTdVdTdiWWhhWjEweUJnPT0KLS0tLS1FTkQgU1NIIFNJR05BVFVSRS0tLS0t"
---

# ADR-20261231-1baff8: sealit check command: zero-config diff coverage and mutation contract

- **Scope**: `contract`
- **Status**: `accepted`
- **Linked Ticket**: `L-37`
- **Supersedes / Modifies**: `None`
- **Governed Files**: `docs/specs/cap-04-single-path-measured-gate.md, PRODUCT.md`

## 1. Context & Spec Drift Trigger
Implements ADR-20261231-c98050 item 1 and Phase 1 (v0.3.0) of docs/roadmap/04-adoption-ladder.md. Adopting sealit gate today requires sealit init (60 files), an active session, and signing keys. Teams evaluating Sealit on a first PR need a read-only CLI command that catches assertion-free AI tests on changed lines with zero setup and emits stable JSON and Markdown for PR comments and later workstreams. Options compared: (a) add a --no-config flag to sealit gate, rejected because gate writes session.lastGate and authorizes Level 3 merge receipts; (b) ship a standalone check binary outside @sealit/cli, rejected because it duplicates stack detection and coverage/mutation parsers; (c) add a dedicated read-only sealit check subcommand in @sealit/cli that never writes session state or receipts, chosen.

## 2. Decision
1) Add sealit check [--base <ref>] [--format text|json|markdown] [--mutation auto|on|off] [--budget <seconds>] [--max-mutants <n>] [--fail-on survived|coverage|any|none]. 2) Defaults: --format text (or json under --json), --mutation auto, --budget 180, --max-mutants 60, --fail-on survived. 3) Stable JSON contract: { base, head, coverage: { pct, uncovered: [{ file, lines }] }, mutation: { score, measured, survived: [{ file, line, mutator, replacement }], budgetExhausted }, verdict: 'pass'|'fail', reasons: [] }. 4) When time or mutant budgets run out, check sets mutation.budgetExhausted = true and reports partial results rather than crashing. 5) Report output (--format text|json|markdown) writes to stdout on both pass (exit 0) and fail (exit 1) verdicts; invalid flags exit 2 on stderr. 6) sealit check is strictly advisory: it requires no config, session, hooks, or keys, leaves git status clean, and never writes session.lastGate or merge receipts.

## 3. Consequences & Reversal Criteria
Enables Level 0 adoption via npx --yes @sealit/cli check and fmatar/sealit-action@v1 while preserving Level 3 proof boundaries (only sealit gate + signed receipt authorizes merges). Establishes a public JSON schema for check consumed by sealit-action and future caught-report tooling. Reversal: deprecate flags or JSON fields across two minor versions before removal.
