# OSS Plan

- **Status**: Active
- **Who**: A solo developer working with one or more AI agents, and open-source maintainers
- **Goal**: Make Sealit the default way a developer proves AI-written code before merge, and make adoption measurable

In solo use, the "second party" Sealit guards against is the agent. That drives the priorities below.

## Done when

1. **Two or more parallel agent worktrees can each seal a PR and merge in any order through the GitHub or GitLab UI**, with no re-gating, re-signing, or manual ledger edits.
2. **An agent can't accept an ADR or approve a receipt without a key held by a human.**
3. **A maintainer can accept a sealed PR from a fork.**
4. **An adoption snapshot is published every month.**
5. **A new user goes from `npx @sealit/cli init` to a first sealed PR in under 15 minutes**, measured in usability sessions.

---

## A. Measure adoption (start now)

**No telemetry in the CLI.** Zero dependencies and local-first operation are part of the product. Any opt-in telemetry would need its own ADR.

Public repos carry their own evidence: `.agent/sealit-config.json` shows a repo adopted Sealit, and `docs/AUDIT_CHAIN.jsonl` shows when PRs were sealed and by how many signers.

| Metric | Definition | Source | Why it matters |
| :--- | :--- | :--- | :--- |
| **Active sealed repos** (main metric) | Public repos with at least one new Stage 7 receipt in the last 30 days | GitHub code search for `.agent/sealit-config.json`, then read each repo's ledger | Counts real use, not installs |
| Adopted repos | Public repos containing `.agent/sealit-config.json` or `sealit-quality-gate.yml` | GitHub code search | Top of the funnel |
| 90-day retention | Share of repos whose first receipt is 90+ days old that added a receipt in the last 30 days | Ledgers | Shows whether people keep using it |
| Multi-signer repos | Active repos with 2+ principals in `.agent/allowed_signers` or 2+ distinct receipt reviewers | Ledgers and signer files | Organic team use; feeds Gate A |
| npm weekly downloads | `@sealit/cli` downloads | npm | Trend only; inflated by repeated `npx` runs |
| Stars, forks, outside contributors | GitHub repo stats | GitHub | Trend only |
| Team / Enterprise demand | Issues labelled `signal:team` or `signal:enterprise`, counted per distinct organization | GitHub issues | Feeds Gates A and B |
| Time to first sealed PR | Minutes from `init` to a first sealed PR | Usability sessions | Onboarding friction |

> [!NOTE]
> Private repos are invisible to this method, so every count undercounts. That's acceptable: the numbers are for trends and gate decisions, not marketing claims.

| ID | Work item |
| :--- | :--- |
| A1 | **Adoption report script.** Maintainer tooling that runs the code search, reads public ledgers, and computes the metrics above. Kept out of the published npm package. |
| A2 | **Demand signals.** Add `signal:team` and `signal:enterprise` labels and an issue template asking what would make someone use Sealit with their team. |
| A3 | **Monthly snapshot.** Publish the numbers in `docs/roadmap/adoption.md`, with a short note on what changed. |

---

## B. Parallel agents for one person (priority 1)

### Why: tested behavior today

Two branches were cut from the same `develop` and both sealed, then branch A merged first. This was tested in a throwaway repo using the repo's own `ledger.mjs` and `receipt.mjs`.

| # | Scenario | Result |
| :--- | :--- | :--- |
| 1 | Branch B's receipt before `develop` moves | ✅ Valid |
| 2 | Branch B after merging `develop` in (GitHub "Update branch") | ❌ Conflicts in `docs/AUDIT_CHAIN.jsonl` (with local merge driver: merges, then ❌ invalid receipt needing re-gate & re-sign) |
| 3 | Branch B after rebasing onto `develop` | ❌ Conflicts in `docs/AUDIT_CHAIN.jsonl` (with local merge driver: rebases, then ❌ invalid receipt needing re-gate & re-sign) |
| 4 | `develop` after merging the stale but sealed branch B directly | ❌ Plain server merge conflicts in `docs/AUDIT_CHAIN.jsonl`; with local merge driver: ✅ valid for `--no-ff` merge commit (push blocked by `LAYER_4_PROTECTED_PUSH`), ❌ invalid for `--squash` merge |
| 5 | Branch B checked against the advanced `develop` | ✅ Valid |
| 6 | Branch B after `sealit audit reindex --write` and an audit-only commit | ✅ Valid on branch B |
| 7 | Plain git merge or squash of the reindexed branch B (no custom merge driver, like GitHub's server) | ❌ Conflict in `docs/AUDIT_CHAIN.jsonl` (both `--no-ff` and `--squash`) |
| — | The same `--no-ff` merge with `sealit audit merge-driver` configured locally | ✅ Clean, chain valid (still blocked from direct push to `develop`; squash of stale branch still rejected by verifier) |

**What this shows:**

- **The verifier already accepts a 2-parent clean `--no-ff` merge of a stale sealed branch** (rows 4–5, `verifyTwoParentCleanMerge` in [receipt.mjs](../../.agent/scripts/lib/receipt.mjs)), **but rejects a single-parent `--squash` merge of that same stale branch**.
- **Re-sealing is forced by four things:**
  1. `applyBranchProtection` sets `strict: true` ([hooks.mjs](../../.agent/scripts/lib/hooks.mjs)), so branches must be updated first (rows 2–3).
  2. Every PR appends to the same file, and GitHub's server-side merge can't run custom merge drivers (rows 4 and 7).
  3. Merging locally with the driver isn't an option either, because the pre-push guard blocks pushes to `develop` (`LAYER_4_PROTECTED_PUSH` in [guard.mjs](../../.agent/scripts/lib/guard.mjs)).
  4. Single-parent squash commits onto an advanced `develop` aren't handled by `verifyTwoParentCleanMerge`.

### Work items

| ID | Item | Needs ADR | Depends on |
| :--- | :--- | :--- | :--- |
| O1 | **One file per audit record.** Write each receipt and event to `docs/audit/records/YYYY/MM/<timestamp>-<id>.json`, signed as today. Git's commit history provides ordering and tamper-evidence. The verifier rejects any diff that edits or deletes an existing record. Freeze the current `AUDIT_CHAIN.jsonl` with the existing `EPOCH_CHECKPOINT` mechanism so history still verifies. **Acceptance:** the scenarios above become regression tests in `tests/unit/`, and rows 2, 3, 4, and 7 no longer conflict. | Yes (CAP-05) | O2 |
| O13 | **Squash-merge verification for stale sealed branches.** Accept a single-parent squash commit on a protected branch when its content tree equals a clean 3-way merge of `(parent, mergeBase, sealedTree)` and the receipt is not replayed. | Yes (CAP-05) | O2 |
| O2 | **Real format versioning.** Receipts carry `version: '0.1.0'`, but it's hardcoded and the verifier never reads it, and ledger records carry no version at all. Make it a checked format version on receipts and records, with the verifier accepting every known version and rejecting unknown ones. | Yes (CAP-05) | — |
| O3 | **Stop requiring up-to-date branches.** `protect` sets `strict: false` by default (configurable via `--strict`). The verifier's clean-merge check replaces it. **Mitigation** for PRs that merge cleanly as text but break together: the CI gate already runs on every push to `develop`; make a failure there block the release. | Yes (CAP-01) | O1, O13 |
| O4 | **Collision-free ADR IDs.** Replace sequential `ADR-037` with an ID that can't collide (for example `ADR-<yyyymmdd>-<shorthash>`), keep reading existing numeric IDs, detect ID collisions against the target base tip (not only `merge-base`), and generate the `PRODUCT.md` ADR index on demand instead of rewriting it on every PR (`syncProductAdrIndex`). | Yes (CAP-03) | — |

---

## C. Human approvals an agent can't fake (priority 1)

| ID | Item | Needs ADR | Depends on |
| :--- | :--- | :--- | :--- |
| O5 | **SSH signing by default.** When `init` finds an SSH key, set up `.agent/allowed_signers` automatically. Keep HMAC as a fallback, with a clear warning. Today HMAC is the default unless `--sshsig` is passed, and the README already notes that HMAC doesn't stop an agent running in the same shell. With a hardware key or a touch-to-sign SSH agent, signing requires a human physically present. | Yes (CAP-06) | — |
| O6 | **Signed ADR decisions.** `adr decide` signs the decision. `checkSpecDrift` counts an ADR as accepted only if that signature is valid. Today it reads `status: accepted` from the file's frontmatter ([drift.mjs](../../.agent/scripts/lib/drift.mjs)), and the `ADR_APPROVED` ledger record is unsigned and never checked, so an agent can accept an ADR by editing one line. | Yes (CAP-03) | O5 (in HMAC mode the agent can read the key) |

---

## D. Adoption by open-source maintainers (priority 2)

| ID | Item | Needs ADR |
| :--- | :--- | :--- |
| O7 | **Fork PR path.** The generated workflow rejects every fork PR today. Add a supported path: a maintainer pulls the fork branch into a same-repo branch, then gates and seals it there. Automate the steps. | Yes (CI workflow) |
| O8 | **Same measurement quality in every language**, starting with Python. Python mutation scores currently cover the whole repo, not just changed lines (Sealit warns about this). | Depends on change |
| O9 | **Reduce onboarding friction.** Run usability sessions, measure time to first sealed PR, and fix the top blockers. | No |

---

## E. Hygiene (priority 3)

| ID | Item | Needs ADR |
| :--- | :--- | :--- |
| O10 | **Pin GitHub Actions to full commit SHAs** in generated workflows and in `release.yml`, which use floating tags like `@v4` and `@v7` today. npm provenance is already enabled. | Yes (CI workflow) |
| O11 | **Verify without full history.** CI currently fetches everything (`fetch-depth: 0`), which gets slow on large repos. | Yes (CAP-05) |
| O12 | **Optional export to in-toto/DSSE**, so tools outside Sealit can check receipts. Read-only; the repo stays the source of truth. | Yes (CAP-05) |

---

## Sequencing

```mermaid
flowchart LR
  A["A. Measure adoption"]
  O2["O2 Format version"] --> O1["O1 One file per record"] --> O3["O3 strict: false"]
  O5["O5 SSH signing default"] --> O6["O6 Signed ADR decisions"]
  O4["O4 Collision-free ADR IDs"]
  O3 --> D["D. Maintainer adoption"]
  O6 --> D
  D --> E["E. Hygiene"]
```

Workstream A starts immediately and runs throughout. Workstreams B and C run in parallel.

## Not in OSS, and why

| Capability | Plan | Reason |
| :--- | :--- | :--- |
| Requiring a second person to countersign | Team | Needs two humans |
| Merge queues and merge trains | Team | Only matters with many concurrent authors |
| Signer onboarding, rotation, and removal | Team | Mostly a multi-person concern |
| Org-wide policy, role-scoped signers | Enterprise | Needs an organization |
| Revocation infrastructure, external evidence stores | Enterprise | Needs an organization |
| Anything hosted | — | Not planned (see [roadmap strategy](./README.md#strategy)) |
