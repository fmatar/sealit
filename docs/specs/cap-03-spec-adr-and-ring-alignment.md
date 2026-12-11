# CAP-03: Spec, ADR & Concentric Ring Alignment

- **Capability ID**: `CAP-03`
- **Governing Modules**: `.agent/scripts/lib/arch.mjs` (Ring 1), `.agent/scripts/lib/drift.mjs` (Ring 1)
- **Enforced Invariants**: `INV-02`, `INV-03`

## 1. Inputs
- Commit-sourced `ChangeSet` (`diff-tree` + `cat-file --batch` for authoritative `gate`/`pre-push`) or working-tree `ChangeSet` (`diff-index` + untracked files for advisory `sealit drift`) between `mergeBase` (`develop` or `main`) and target across `PRODUCT.md`, `docs/PRD.md`, `docs/SRS.md`, `docs/specs/*.md`, `.archlens/policy.json`, gate policy files (`.agent/sealit-config.json`, `stryker.config.json`, `.agent/allowed_signers`, and vendored `.agent/scripts/**` in consumer repositories via `GATE_POLICY_DRIFT` per `ADR-021`/`ADR-028`), structural dependency manifests, schemas (`.sql`, `.graphql`, `.proto`, `schema.prisma`), and OpenAPI/Swagger contracts.
- Architectural Decision Records in `docs/adr/ADR-*.md` and MADR `docs/adr/NNNN-*.md` (checked against base ADRs for `ADR_MUTATION` and `ADR_ID_COLLISION`) and source modules governed by `.archlens/policy.json`.

## 2. Domain Rules
1. **Universal ADR Approval Gate, Explicit `files:` Trigger Binding & Dual-Format Support (`INV-03`, `ADR-028`)**: ADRs created via `adr create` start in `pending_approval` regardless of scope (`technical`, `architectural`, `product`, `contract`), auto-populate `files: [...]` from active working-tree drift triggers (or `--files`), and reject blanket wildcards (`*`, `**`, `**/*`, `.`, `./`). `resolveNextAdrId` scans both `ADR-NNN` and `NNNN-slug.md` sequences to prevent ID collisions. Frontmatter-less `NNNN-slug.md` domain notes default to `informational`, while `adr decide --status approve` transitions `ADR-NNN` or stamps `NNNN-slug.md` (with `files:` if absent) to `accepted`. `checkSpecDrift` requires every trigger to be covered by an accepted ADR's `files:` (or `supersedes:` for superseded base ADRs) and requires `scope: architectural` for `GATE_POLICY_DRIFT`, `SPEC_DELETED`, and `ADR_MUTATION`.
2. **Structural Manifest, Gate Script, Workflow & OpenAPI Precision (`ADR-033`)**: Unrelated `package.json` metadata/script edits do not trigger false dependency drift, while edits to `package.json` scripts invoked by configured `sealit-config.json` commands (including `pre*`/`post*`/`postinstall`/`prepare` lifecycle hooks and transitive sub-scripts) or any `.github/workflows/*.ya?ml` raise `GATE_POLICY_DRIFT` (`architectural`), Yarn `resolutions`/pnpm `pnpm` overrides raise `DEPENDENCY_DRIFT`, `ARCHITECTURE_POLICY_DRIFT` (for default or custom `archlens.policyPath`) requires `scope: architectural`, valid OpenAPI YAML apostrophes pass cleanly, test-fixture contracts are ignored, and multi-line YAML frontmatter lists in ADRs are supported.
3. **Lexical Concentric Ring & Cycle Governance (`ADR-033`)**: `checkArchRings` tokenizes JS/TS/JSX sources (handling comments, regex literals, string/template literals, dotted filenames, ES2022 string exports, bare `.`/`..`, and cross-`src` sha-mode targets) to enforce inward-only dependencies and zero inter-module cycles across `.archlens/policy.json` rings.
4. **Cryptographic Alignment Hashes**: `computeAlignmentHashes` computes deterministic SHA-256 `specHash` (including nested `docs/specs/**/*.md`) and `adrHashes` bound into every Stage 7 merge receipt.

## 3. Outputs & Acceptance Criteria
- `sealit drift` exits `0` when aligned or accompanied by an `accepted` ADR, and exits `1` when unapproved or missing ADRs exist.
- `checkArchRings` reports `passed: true` with `0` inward violations and `0` cycles.
