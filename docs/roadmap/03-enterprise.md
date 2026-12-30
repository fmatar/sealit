# Enterprise Plan

- **Status**: Not started. Begins when [Gate B](./README.md#phase-gates) is met.
- **Who**: 50+ engineers, many repos, auditors
- **Goal**: Org-wide policy, scoped and revocable authority, and evidence auditors can use

> [!WARNING]
> Every item here is a **hypothesis**, not a validated requirement. Several pull against Sealit's core principles: **zero runtime dependencies** and **the repo is the source of truth**. Validate each with design partners before building. The table lists each item's tension.

## Done when (draft)

1. **A security team can set a minimum policy across many repos** that no individual repo can weaken.
2. **Authority to approve architecture, policy, or dependency changes can be limited to specific roles.**
3. **Offboarding an engineer revokes their signing authority immediately**, without invalidating their past receipts.
4. **An auditor can answer "show every release last quarter with its approver, ADRs, and measured scores"** without cloning every repo.

## Work items

| ID | Item | Builds on | Tension with core principles |
| :--- | :--- | :--- | :--- |
| E1 | **Org policy that repos can only tighten.** A repo pins an org policy file by hash; its effective policy is the stricter of the two. | ADR-021's rule that policy can only tighten, applied across repos instead of across commits | None, if the org policy is pinned by hash in the repo rather than fetched live |
| E2 | **Role- and path-scoped signers.** For example: architecture ADRs and `.archlens/policy.json` need `@arch`; gate policy and exemptions need `@security`; dependency changes need `@platform`. | ADR `scope` field, drift trigger types, Team T1–T2 | None; uses existing files |
| E3 | **Short-lived certificates and revocation.** Use OpenSSH `cert-authority` entries in `allowed_signers` and revocation files (`ssh-keygen -Y verify -r`); both are built into OpenSSH. Sigstore/OIDC only as an optional plugin. | Current SSH signing, Team T6 | None on the OpenSSH path. Sigstore would add dependencies, so keep it optional |
| E4 | **Evidence for auditors.** A query CLI over receipts across many repos, plus an optional mirror of exported receipts to write-once storage or a SIEM. | OSS O12 (in-toto/DSSE export) | The repo stays canonical; mirroring is an extra output, not a replacement |
| E5 | **Break-glass and exception lifecycle.** A time-limited emergency override signed by an authorized role, which must be reconciled within a set window. Mutant exemptions get an owner and an expiry date. | Existing exemption model, Team T8 | Must not become a quiet bypass; needs its own ADR and bypass tests |
| E6 | **Fleet rollout.** Reusable CI workflows, pinned Sealit versions across repos, `sealit doctor --fleet` reports, and more SCM platforms (GitHub Enterprise Server, GitLab self-managed, Azure DevOps, Bitbucket). | Existing GitHub and GitLab workflow generators | None |
| E7 | **Cross-repo contract drift**, covering OpenAPI and Protobuf producers and consumers in different repos. | Existing contract drift triggers | Large scope; likely last |

## Questions for design partners

1. **Do your auditors accept a git repository as the system of record**, or do they require external write-once storage? Decides E4's priority.
2. **Who should hold signing keys:** individual engineers, CI, or both? Decides E3's design.
3. **Which roles must approve which kinds of change?** Shapes E2.
4. **How many repos, and on which SCM platforms?** Decides E6's scope.
5. **Is a time-limited emergency override acceptable**, or must every merge carry a full receipt? Decides E5.

## Out of scope

- Hosted services operated by Sealit
- Replacing the in-repo receipts with an external store
