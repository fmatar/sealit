---
name: sealit-adr
description: "Use when changing PRODUCT.md, docs/specs/, .archlens/policy.json, dependencies, schemas, or API contracts, weighing hard-to-reverse trade-offs, or resolving sealit drift."
---

# Architecture Decision Records & Drift Alignment (`sealit-adr`)

## When to use / When NOT to use
- **Use when** `sealit drift` reports undeclared drift, before modifying `PRODUCT.md`, `docs/PRD.md`, `docs/SRS.md`, `docs/specs/*.md`, `.archlens/policy.json`, gate policy files, structural manifest dependencies (`package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`, `pom.xml`), DB schemas, or OpenAPI/GraphQL/Protobuf contracts, or when locking a non-obvious architectural trade-off.
- **Not for** easily reversible internal refactors within existing layer boundaries or non-structural `package.json` metadata edits (`version`, unrelated `scripts`, `files`).

## Engine check
Check for `.agent/sealit-config.json`:
- **Present**: use the `node .agent/scripts/sealit-engine.mjs drift` and `adr` commands below.
- **Absent** (skills installed standalone without the engine): author a MADR file at `docs/adr/NNNN-slug.md` comparing options, trade-offs, and reversal criteria, and wait for explicit human sign-off before marking it accepted. Never report drift or layer checks as measured by the engine; mention `/sealit init` once if mechanical enforcement is desired.

## When to Proactively Offer an ADR (Beyond Mandatory Drift Triggers)
Offer an ADR during design or refactoring only when **all three** hold:
1. **Hard-to-undo change (`One-Way` door)**: Changing course later carries real migration or lock-in cost.
2. **Surprising without context**: A future engineer reading the code would wonder why the obvious path was not taken.
3. **Genuine trade-off**: Credible alternatives were rejected for non-obvious reasons worth preserving.

For `architectural` or `contract` decisions with competing shapes, **design it twice** first: sketch at least two distinct module interfaces/topologies and compare them on interface depth, layer locality, and reversal cost before drafting the ADR.

## Collision-Free IDs, Signed Decisions & Dual Format Support (`docs/adr/`)
- `adr create` allocates collision-free `ADR-<yyyymmdd>-<hex6>` IDs by default (avoiding parallel-branch numbering conflicts and leaving `PRODUCT.md` untouched until `adr index --write` is requested) while continuing to read legacy `ADR-NNN-slug.md` and MADR `NNNN-slug.md` files.
- `adr decide --status approve` cryptographically signs the decision (`decisionSig` via OpenSSH `SSHSIG` or `HMAC-SHA256`); hand-editing `status: accepted` without a valid signature fails `sealit drift` and `sealit gate`. Lightweight `NNNN-slug.md` notes without frontmatter default to `informational` until signed via `adr decide`.

## Steps

```bash
# 1. Inspect spec, policy, dependency, contract, and ring drift
node .agent/scripts/sealit-engine.mjs drift

# 2. Create a pending ADR in docs/adr/ (auto-populates `files:` from active triggers, or pass `--files` explicitly; blanket `*`/`**` globs are rejected)
node .agent/scripts/sealit-engine.mjs adr create \
  --title "<Short Decision Title>" \
  --scope <technical|architectural|product|contract> \
  --files "PRODUCT.md,docs/specs/*" \
  --ticket <id> \
  --supersedes "<CAP-XX or ADR-00X>" \
  --context "<Trigger & options compared>" \
  --decision "<Chosen interface/design & constraints>" \
  --consequences "<Trade-offs, rejected option rationale & reversal criteria>"

# 3. Present the ADR to the human; after explicit approval, record decision (stamps `files:` on MADR notes if omitted)
node .agent/scripts/sealit-engine.mjs adr decide \
  --id ADR-00X \
  --status approve \
  --reviewer "@reviewer" \
  --reason "<rationale>"
```

## Confirm with user before
- Running `adr decide --status approve` on any ADR (`pending_approval` and `proposed` ADRs require explicit human sign-off).

## Done when
When `.agent/sealit-config.json` is present, `node .agent/scripts/sealit-engine.mjs drift` exits `0` with `0` unapproved ADRs and `0` layer rule violations (standalone mode: the human has signed off on the MADR file).
