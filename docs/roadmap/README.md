# Sealit Roadmap: OSS → Team → Enterprise

- **Status**: Direction, not commitments. This is not a spec.
- **Last updated**: 2026-12-31 (baseline: v0.2.1)

> [!IMPORTANT]
> Most items in these plans change `PRODUCT.md`, `docs/specs/*`, CI workflows, branch protection defaults, or the receipt format. Under **INV-03**, each one needs an accepted ADR before implementation. These documents frame the decisions; they don't make them.

## Strategy

1. **Grow the OSS base first, and measure it.** Adoption is measured from public evidence (receipts in public repos), not telemetry. See [OSS plan § A](./01-oss.md#a-measure-adoption-start-now).
2. **Start Team only after Gate A is met, and Enterprise only after Gate B.** Thresholds are below.
3. **No tier ever changes what "verified" means.** Gate rules, the receipt format, and `sealit verify` stay identical and free in every tier. Anyone can verify any receipt with the OSS CLI.
4. **No Pro tier is planned.** Everything a solo developer needs is in OSS. Revisit only if solo users repeatedly ask for something that genuinely needs a server (for example, shareable proof pages).

## The three plans

| Plan | Who | Core job | Status |
| :--- | :--- | :--- | :--- |
| [OSS](./01-oss.md) | A solo developer working with AI agents; open-source maintainers | Parallel agents without conflicts, human approvals an agent can't fake, measurable adoption | **Active** |
| [Adoption ladder](./04-adoption-ladder.md) | Anyone evaluating Sealit | Prove value on the first PR, then opt into stronger guarantees one level at a time | **Active** |
| [Team](./02-team.md) | 5–50 engineers sharing repos | Real two-person review, merge queues, teammate onboarding and signer lifecycle | Starts at Gate A |
| [Enterprise](./03-enterprise.md) | 50+ engineers, many repos, auditors | Org-wide policy, scoped and revocable authority, exportable evidence | Starts at Gate B |

## Phase gates

```mermaid
flowchart LR
  O["OSS: grow & measure"] --> GA{"Gate A"}
  GA -- met --> T["Team"]
  GA -- not yet --> O
  T --> GB{"Gate B"}
  GB -- met --> E["Enterprise"]
  GB -- not yet --> T
```

Metric definitions are in the [OSS plan](./01-oss.md#a-measure-adoption-start-now).

**Gate A: start Team work when all of these hold**

| Signal | Proposed threshold |
| :--- | :--- |
| Active sealed repos (public repos with a new receipt in the last 30 days) | ≥ 100 |
| Active repos with 2 or more distinct signers (organic team use) | ≥ 20 |
| Team-feature requests from distinct organizations (`signal:team` issues) | ≥ 10 |
| 90-day retention of repos that sealed their first PR | ≥ 40% |

**Gate B: start Enterprise work when all of these hold**

| Signal | Proposed threshold |
| :--- | :--- |
| Team plan exit criteria shipped | All |
| Design partners (organizations with 50+ engineers) committed to a pilot | ≥ 3 |
| Enterprise-feature requests from distinct organizations (`signal:enterprise` issues) | ≥ 5 |

> [!NOTE]
> These thresholds are first guesses. Review them quarterly against the adoption snapshots and record any change in this file with the date and reason.

## Changes since the first draft

These moved from Team or Enterprise into OSS. A single developer running agents in parallel worktrees hits the same problems as a team, and they affect what every receipt means:

- Conflict-free receipt storage
- Not requiring branches to be up to date with `develop` (`strict: false`)
- Collision-free ADR IDs
- A version number on the receipt format
- Pinning GitHub Actions to commit SHAs
