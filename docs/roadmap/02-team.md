# Team Plan

- **Status**: Not started. Begins when [Gate A](./README.md#phase-gates) is met.
- **Who**: 5–50 engineers sharing repos
- **Goal**: Real two-person review, and parallel work across people without friction
- **Prerequisites from OSS**: O1–O6 (conflict-free records, format version, `strict: false`, collision-free ADR IDs, SSH signing by default, signed ADR decisions)

> [!NOTE]
> Licensing and pricing for Team are undecided. Whatever is decided, the verifier, the gate rules, and the receipt format stay in OSS.

## Done when

1. **When a repo turns on team mode, no code receipt verifies if the approving principal is the author's principal.**
2. **No ADR counts as accepted when its approver is its author.**
3. **Five concurrent sealed PRs from different people merge through a merge queue in any order**, with no re-sealing.
4. **A new teammate goes from clone to first sealed PR with one command.**
5. **Removing a signer doesn't invalidate the receipts they signed earlier.**

## Work items

| ID | Item | Needs ADR | Notes |
| :--- | :--- | :--- | :--- |
| T1 | **Countersigned receipts.** The author seals; a different principal countersigns. In team mode, the verifier requires two distinct principals for `mode: code`. | Yes (CAP-05) | Alternative: CI checks the platform's PR review API. That needs a token, so it can't run in local hooks. |
| T2 | **Author ≠ approver for ADRs.** Extends OSS O6: the signer of an ADR decision must differ from the ADR's author. | Yes (CAP-03) | — |
| T3 | **At least one required approval by default.** `protect` defaults `requiredApprovals` to 1 in team mode (0 today). | Yes (CAP-01) | — |
| T4 | **Merge queues and merge trains.** Add a `merge_group` trigger to the generated GitHub workflow and GitLab merge-train support. Verify the queue's temporary merge commit with the existing clean-merge check, so no new signature is needed. | Yes (CI workflow) | **Spike first:** confirm GitHub's queue commit shape matches what `verifyTwoParentCleanMerge` expects. |
| T5 | **`sealit onboard`.** Installs hooks, checks that the teammate's SSH key matches a principal in `.agent/allowed_signers`, and runs a test sign and verify. | No | — |
| T6 | **`sealit signers add \| revoke \| list`.** Uses OpenSSH `valid-after` / `valid-before` options so removing a signer keeps their earlier receipts verifiable (builds on the existing `verify-time` handling). | Yes (CAP-05) | — |
| T7 | **HMAC warning for teams.** `doctor` warns when HMAC signing is used in a repo with more than one committer, since a shared key gives no individual attribution. | No | — |
| T8 | **Exemption overview.** List active mutant exemptions with owner, reason, and age. | No | — |

## Sequencing

```mermaid
flowchart LR
  T1["T1 Countersigned receipts"] --> T3["T3 Required approval default"]
  T2["T2 Author ≠ approver for ADRs"]
  T4["T4 Merge queue (spike first)"]
  T5["T5 sealit onboard"] --> T6["T6 Signer lifecycle"]
  T7["T7 HMAC team warning"]
  T8["T8 Exemption overview"]
```

## What to measure

| Metric | Why |
| :--- | :--- |
| Multi-signer repos (public) | Is team use growing? |
| Share of code receipts that are countersigned | Is two-person review actually used? |
| Median time from PR opened to merged in multi-signer repos (public) | Does parallel work stay smooth? |
| `signal:enterprise` requests | Feeds [Gate B](./README.md#phase-gates) |

## Out of scope for Team

- Cross-repo or org-wide policy
- Identity provider or OIDC integration
- External audit storage
