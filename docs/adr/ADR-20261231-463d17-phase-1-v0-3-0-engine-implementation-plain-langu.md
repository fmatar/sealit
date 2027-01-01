---
id: ADR-20261231-463d17
title: "Phase 1 v0.3.0 engine implementation, plain-language CLI display, and sealit-action execution model"
scope: architectural
status: accepted
ticket: L-37
supersedes: []
files: [.agent/scripts/sealit-engine.mjs, .agent/scripts/lib/cli-format.mjs, .agent/scripts/lib/measure.mjs, .agent/scripts/lib/parsers.mjs, .agent/scripts/lib/stack.mjs, .agent/scripts/lib/install.mjs, .agent/scripts/lib/guard.mjs, .github/workflows/cross-platform-tests.yml, PRODUCT.md]
createdAt: 2026-12-31T22:55:43.761Z
decidedBy: "@fmatar"
decidedAt: 2026-12-31T22:56:26.630Z
decisionReason: "Approved Phase 1 kernel implementation, plain-language CLI display, CI timeout hardening, and sealit-action execution model"
decisionAlg: SSHSIG
decisionPrincipal: "@fmatar"
decisionKeyId: "e5d5d6bb23fb7629"
decisionSig: "LS0tLS1CRUdJTiBTU0ggU0lHTkFUVVJFLS0tLS0KVTFOSVUwbEhBQUFBQVFBQUFETUFBQUFMYzNOb0xXVmtNalUxTVRrQUFBQWd5eVh4OTVvODNlcTk3RTZuRG5RM0IvRForbwpZcGVhb2g1T1ZwQWpocDMxVUFBQUFPYzJWaGJHbDBMWEpsWTJWcGNIUUFBQUFBQUFBQUJuTm9ZVFV4TWdBQUFGTUFBQUFMCmMzTm9MV1ZrTWpVMU1Ua0FBQUJBb0U5MnJXNHJ0RGowYTZGVzJMNXdkL3IwTWswSGUrbHk0WFZVOTNTNlhIWGV1b1FuZFkKdjNiSE9KR0VhRDRxdmF1S0ozZHZDbTRPa212a2Yyd21kbkFBPT0KLS0tLS1FTkQgU1NIIFNJR05BVFVSRS0tLS0t"
---

# ADR-20261231-463d17: Phase 1 v0.3.0 engine implementation, plain-language CLI display, and sealit-action execution model

- **Scope**: `architectural`
- **Status**: `accepted`
- **Linked Ticket**: `L-37`
- **Supersedes / Modifies**: `None`
- **Governed Files**: `.agent/scripts/sealit-engine.mjs, .agent/scripts/lib/cli-format.mjs, .agent/scripts/lib/measure.mjs, .agent/scripts/lib/parsers.mjs, .agent/scripts/lib/stack.mjs, .agent/scripts/lib/install.mjs, .agent/scripts/lib/guard.mjs, .github/workflows/cross-platform-tests.yml, PRODUCT.md`

## 1. Context & Spec Drift Trigger
Implements ADR-20261231-dc46d3 items 1-6 and ADR-20261231-c98050 item 5 for v0.3.0. Three architectural constraints apply: (1) the runtime kernel in .agent/scripts must remain fixed at 19 files (<=850 LOC each, zero runtime deps, zero ring violations); (2) most fresh JS, Python, and Go repos lack pre-configured Stryker, mutmut, or go-mutesting, so relying solely on external mutation tools would skip mutation on first run; (3) fmatar/sealit-action must comment on pull requests without exposing secrets to untrusted fork code, and cross-platform CI jobs must fail fast on subtest timeouts. Options compared: (a) bundle external mutators as npm dependencies, rejected by the zero-dependency invariant; (b) mutate working-tree files in place during check, rejected because crashes or generated reports would dirty git status; (c) execute zero-config coverage and built-in diff-line source mutation inside an isolated temporary workspace copy when no external mutator is configured, and run sealit-action as a pull_request-only composite action pinned to @sealit/cli@0.3.0, chosen.

## 2. Decision
1) Implement runCheck inside existing Ring 0-3 modules (stack.mjs, parsers.mjs, measure.mjs, cli-format.mjs, sealit-engine.mjs, install.mjs) keeping 19 files, <=850 LOC, and 0 deps: extend parseCoverageReport with uncovered line lists and parseMutationReport with survivedMutants details; run temporary coverage and built-in shell-free diff-line mutation (JS/TS, Python, Go, Rust, Java operators/literals/conditions) in an isolated os.tmpdir() workspace copy so repoRoot stays clean. 2) Apply plain-language display terms from GLOSSARY.md (merge receipt, layer rules, archived history, hard-to-undo / easy-to-undo change, Sealit engine) across cli-format.mjs, guard.mjs PR summaries, skills, and a <=120-line README while keeping all stored JSON fields, event names, and CI workflow step markers unchanged. 3) Harden cross-platform-tests.yml with timeout-minutes: 20 and abort-signal child cleanup in stryker-runner.test.mjs. 4) Ship fmatar/sealit-action in a standalone repository (root action.yml, no .github/workflows for GitHub Marketplace eligibility) that pins actions/setup-node by 40-char SHA and @sealit/cli@0.3.0, runs on pull_request with contents: read and pull-requests: write, updates a single sticky comment marker in place, falls back to GITHUB_STEP_SUMMARY on read-only fork tokens, never uses pull_request_target, and emits mutation-score, coverage-pct, and survived-count outputs.

## 3. Consequences & Reversal Criteria
Delivers real changed-line coverage and mutation detection on fresh JS, Python, and Go repos without installing plugins or touching the working tree, keeps every kernel module under 850 LOC, and eliminates 6-hour CI hangs on 3-vCPU runners. Built-in line mutation is heuristic (comment/string-aware lexical operators) rather than full AST instrumentation; teams wanting full AST mutators configure Stryker, cargo-mutants, PITest, mutmut, or go-mutesting, which runCheck uses automatically. Reversal: built-in line mutators can be disabled per invocation via --mutation off.
