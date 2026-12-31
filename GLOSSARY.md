# Domain Glossary: `sealit`

Canonical terminology for the Sealit Alignment + Proof Kernel ([sealit.dev](https://sealit.dev)). Use these exact terms across specs, ADRs, skills, tests, and PR descriptions.

## Core Concepts

- **Proof Kernel**: The 19-module zero-dependency runtime in `.agent/scripts/` enforcing branch guards, spec/ADR alignment, concentric ring topology, measured diff gates, and cryptographic receipts.
  _Avoid_: workbench server, workflow engine, backlog manager.
- **Session**: A branch-bound work unit persisted in `.agent/.sealit-session.json` (`sealit begin` $\rightarrow$ `sealit end`), optionally isolated in a linked git worktree against a configured `baseBranch`.
  _Avoid_: sprint, kanban card.
- **Concentric Ring**: A layer in `.archlens/policy.json` (`domain-core`, `governance-models`, `adapters-orchestrators`, `cli-entrypoints`). Dependencies point strictly inward with zero cycles.
  _Avoid_: horizontal tier.
- **Seam**: The public module interface across which callers and behavioral tests exercise logic without coupling to internal helpers.
  _Avoid_: private hook, mock boundary.
- **Spec Drift (`INV-03`)**: Any structural mutation to `PRODUCT.md`, `docs/PRD.md`, `docs/SRS.md`, `docs/specs/*.md`, `.archlens/policy.json`, gate policy files, dependency manifests, DB schemas, or OpenAPI contracts requiring a cryptographically signed `accepted` ADR in `docs/adr/`.
  _Avoid_: doc mismatch.
- **Signed ADR Decision**: Cryptographic `SSHSIG` or `HMAC-SHA256` signature (`decisionSig`) stamped by `sealit adr decide` over canonical ADR metadata (`id`, `scope`, `status`, `files`, `supersedes`, `decidedBy`, `decidedAt`) and `bodySha256`.
  _Avoid_: hand-edited `status: accepted`.
- **Single-Path Gate (`sealit gate`)**: The sole authoritative verification entrypoint evaluating `docs-only` vs. `code` commit trees, scanning diff secrets, and measuring fresh diff coverage and diff-scoped mutation kills into `session.lastGate`.
  _Avoid_: advisory test run.
- **Stage 7 Gate Receipt (`GATE-RECEIPT-*`)**: A versioned (`0.2.0`), dual-mode `SSHSIG` or `HMAC-SHA256` signed audit record stored per-file under `docs/audit/records/YYYY/MM/<id>.json` (or legacy `docs/AUDIT_CHAIN.jsonl`) binding `headSha`, `baseSha`, `treeSha`, `treeDelta`, `specHash`, `adrHashes`, measured scores, and cold reviewer sign-off.
  _Avoid_: unsigned badge, CI artifact log.
- **Merge Danger (`One-Way` vs. `Two-Way` Door)**: Risk classification of a pull request: `One-Way` when `INV-03` contract, schema, dependency, or policy triggers fire; `Two-Way` when changes remain reversible behind existing module seams.

## Plain Names

User-facing text (CLI output, skills, README, sealit.dev) uses the plain name. The canonical term stays valid as a permanent alias, and stored event names, JSON fields, and receipt formats do not change ([ADR-20261231-c98050](./docs/adr/ADR-20261231-c98050-adoption-ladder-lead-with-sealit-check-and-make-.md)).

| Canonical term | Plain name |
| :--- | :--- |
| Stage 7 Gate Receipt | merge receipt |
| `INV-01` … `INV-04` | the four rules: protected branches, session and one gate, approved decisions, no shell |
| `CAP-01` … `CAP-06` | feature specs, named by what they do |
| Concentric Ring | layer rule |
| `EPOCH_CHECKPOINT` / frozen ledger | archived history |
| `One-Way` / `Two-Way` Door | hard-to-undo / easy-to-undo change |
| 2-axis cold review | two independent reviews (spec and security) |
| Proof Kernel | Sealit engine |
