# Adoption Ladder Plan

- **Status**: Active (Phase 0 complete)
- **Decisions**: [ADR-20261231-c98050](../adr/ADR-20261231-c98050-adoption-ladder-lead-with-sealit-check-and-make-.md) (adoption levels), [ADR-20261231-dc46d3](../adr/ADR-20261231-dc46d3-kernel-boundary-keep-the-19-file-zero-dependency.md) (kernel boundary)
- **Goal**: Make Sealit prove its value on the first pull request, then let teams opt into stronger guarantees one level at a time.

The one-line promise: **Sealit catches when your AI agent fakes its tests.**

## Baseline (measured 2026-12-31, v0.2.1)

These are the "before" numbers every later phase is measured against.

| Measure | Result | How it was measured |
| :--- | :--- | :--- |
| Time for `sealit init` on a fresh repo | under 1 second | Local engine (excludes `npx` download time), two-file Node repo, `init --yes --hmac` |
| Files added by `init` | **60 files, about 12,700 lines** | `git ls-files --others` after `init` (19 engine scripts, 12 skill files, 12 mirrored skill copies, templates, CI workflow, rules files) |
| First gate run after adopting | about 1 second | Same fixture, `begin` → commit → `gate` |
| Steps to merge a one-line docs change to `main` | **13 steps, 2 pull requests** | PR #197 and #198: `begin`, edit, commit, sync, `gate`, `receipt`, push, PR to `develop`, wait, merge, PR to `main`, wait, merge |
| Wall-clock time for that docs change | **about 30 minutes** | Session start to `main` merge, including one Windows CI rerun |
| CI time per PR, quality gate | 3 min 13 s (docs-only) to 6 min 19 s (code) | Range across GitHub Actions runs for PRs #195–#198 (n=4, too few for p50/p95) |
| CI time per PR, cross-platform matrix | 5 to 8.5 minutes; 16.7 minutes with one rerun | Same runs (range, n=4); the Windows runner hit the 240-second parity test timeout once |
| Public repos using Sealit | about 1 | GitHub code search for `.agent/sealit-config.json` |

The first-run cost is the size of what `init` adds and the steps it imposes, not raw speed.

## The four levels

| Level | Name | What you install | What you get |
| :--- | :--- | :--- | :--- |
| 0 | **Check** | One GitHub Action | A PR comment showing coverage and mutation results for changed lines |
| 1 | **Agent rules** | Skills and agent hooks | The agent runs the check before saying it's done; never blocks your commits |
| 2 | **Drift guard** | `.agent/sealit-config.json` | Changes to specs, dependencies, or contracts need an approved decision record |
| 3 | **Proof** | Branch rules, signing key, CI verifier | Human-signed approvals, verified before CI installs anything (Sealit today) |

Level 3 keeps today's guarantees and receipt format. Levels 0 to 2 produce no receipt and are not proof; only a Level 3 receipt checked by `sealit verify` is proof. A repo with no `level` setting is treated as Level 3, and lowering the level needs a signed ADR.

### Which rules apply at each level

| Rule | Level 0 | Level 1 | Level 2 | Level 3 |
| :--- | :---: | :---: | :---: | :---: |
| INV-04: commands run without a shell | yes | yes | yes | yes |
| INV-02: changed-line coverage and mutation checks | advisory | advisory | advisory | blocking |
| INV-02: active session required | no | no | no | yes |
| INV-03: signed ADR for spec, dependency, contract changes | no | no | yes | yes |
| INV-01: protected branches | no | no | no | yes |
| Signed merge receipt | no | no | no | yes |

## Decisions taken (recorded in the ADRs above)

| # | Decision | Choice |
| :--- | :--- | :--- |
| D1 | Where merge receipts live | Local signatures in git notes; CI-signed attestations on GitHub; committed files kept for offline hosts. Specified in its own contract ADR (Phase 2). |
| D2 | New features outside the engine | Separate packages: `fmatar/sealit-action`, `@sealit/mcp`, `fmatar/sealit-bench`. The engine stays at 19 files with zero dependencies. |
| D3 | Default branching for new repos | `main` only; the `develop` → `main` flow is opt-in. |
| D4 | Renaming jargon | Plain names in user-facing text with permanent aliases; stored event names and JSON fields stay the same. See [GLOSSARY.md](../../GLOSSARY.md#plain-names). |
| D5 | Benchmark budget | Start with two agents; expand once the method is proven. |

## Phases

```mermaid
flowchart LR
    P0["Phase 0: Foundations (done)"] --> P1["Phase 1: The check + Action (v0.3.0)"]
    P1 --> P2["Phase 2: Levels + less ceremony (v0.4.0)"]
    P2 --> P3["Phase 3: Standard attestations + human-bound keys (v0.5.0)"]
    P1 --> P4["Phase 4: Benchmark + integrations (parallel)"]
    P3 --> P5["v0.6.0: External audit + stability promise"]
    P4 --> P5
```

| Release | Contents | Done when |
| :--- | :--- | :--- |
| **v0.3.0** | `sealit check` (no config needed, time and mutant budgets, text/JSON/Markdown output); `fmatar/sealit-action` with a sticky PR comment; README cut to about 120 lines with a demo GIF; plain names in CLI output | A fresh JS, Python, and Go repo each get a useful PR comment with zero setup, in under 3 minutes for diffs under 300 lines |
| **v0.4.0** | `init --level` and a `level` config field; docs-only changes merge without a receipt; trunk by default; squash merges safe by default (including after audit migration); receipts in git notes; CI under 3 minutes at p50 | A one-line docs change merges with one PR; zero audit-only commits on `main`; a merge/squash/rebase regression matrix passes |
| **v0.5.0** | Level 3 requires a hardware or confirm-on-use key; HMAC is development-only; an in-toto merge-receipt predicate signed in CI with GitHub artifact attestations; `SECURITY.md` and OpenSSF Scorecard | `gh attestation verify` validates a Sealit receipt; CI rejects HMAC receipts on protected branches by default |
| **v0.6.0** | External security audit; stability promise for config, receipt, and CLI formats; Spec Kit, Kiro, and OpenSpec spec sources; `@sealit/mcp`; first public benchmark | Audit findings published and fixed; benchmark rerunnable with one command |

## Further ADRs required

Each implementing pull request carries its own ADR, citing the two decisions above:

| ADR | Scope | Changes |
| :--- | :--- | :--- |
| `sealit check` command | contract | `docs/specs/cap-04-single-path-measured-gate.md` |
| Level-dependent rules (includes docs-only merges without a receipt at Level 3, trunk-by-default branching, and downgrade protection) | product | `PRODUCT.md`, `cap-01`, `cap-06` |
| Receipt storage (notes and attestations) | contract | `cap-05` |
| `sealit-action` security model (pull_request only, no secrets, fork fallback) | architectural | new Action repo |
| Attestation predicate v1 | contract | new `cap-07` |
| Human-bound keys and HMAC deprecation | architectural | `cap-05`, `cap-06` |
| Spec-source and architecture providers | architectural | `cap-03` |

## Targets

| Measure | Baseline | Target |
| :--- | :--- | :--- |
| Time to first useful result | about 30 minutes to merge a first change; `init` adds 60 files | under 5 minutes with the Action, zero files added |
| CI minutes added per PR (p50) | about 3–6 minutes | under 3 minutes |
| Steps to merge a docs-only change | 13 steps, 2 PRs | 1 PR |
| Public repos using Sealit | about 1 | 100 by v0.6.0 |
| Share of Level 0 users moving to Level 1+ | n/a | 25% |
| Maintainers | 1 | at least 2 |

## Risks

| Risk | Mitigation |
| :--- | :--- |
| Lower levels get mistaken for proof | Docs state what each level does and does not guarantee; only Level 3 produces receipts, and a missing level defaults to Level 3 |
| Attestations tie trust to GitHub | SSH signatures and committed files remain supported for other hosts |
| Mutation runs are slow on large diffs | Time and mutant budgets, with honest "partial result" reporting |
| The benchmark looks biased | Public method and data, human-written fixes as a control group, one-command reruns |
| Breaking existing adopters | Aliases for renamed terms; the verifier accepts old and new receipt storage for two minor releases |
