---
id: ADR-20261231-dc46d3
title: "Kernel boundary: keep the 19-file zero-dependency engine fixed and ship companions as separate packages"
scope: architectural
status: accepted
ticket: L-36
supersedes: []
files: [PRODUCT.md]
createdAt: 2026-12-31T18:45:14.980Z
decidedBy: "@fmatar"
decidedAt: 2026-12-31T18:52:57.389Z
decisionReason: "Approved kernel boundary (adds lib export, provenance pinning, Action event model, and CI attestation scope)"
decisionAlg: SSHSIG
decisionPrincipal: "@fmatar"
decisionKeyId: "e5d5d6bb23fb7629"
decisionSig: "LS0tLS1CRUdJTiBTU0ggU0lHTkFUVVJFLS0tLS0KVTFOSVUwbEhBQUFBQVFBQUFETUFBQUFMYzNOb0xXVmtNalUxTVRrQUFBQWd5eVh4OTVvODNlcTk3RTZuRG5RM0IvRForbwpZcGVhb2g1T1ZwQWpocDMxVUFBQUFPYzJWaGJHbDBMWEpsWTJWcGNIUUFBQUFBQUFBQUJuTm9ZVFV4TWdBQUFGTUFBQUFMCmMzTm9MV1ZrTWpVMU1Ua0FBQUJBMi9FTFQvZzRhNTcxSkIzalRwclZ2aUhFbFRlNmU3THREZ0xxRm9KSTlzQ1VRVTNZK1gKS2I5ZWFZakpRNEtvbVM1QjJjVkxoUk5EVDBPTkxVbm11Q0F3PT0KLS0tLS1FTkQgU1NIIFNJR05BVFVSRS0tLS0t"
---

# ADR-20261231-dc46d3: Kernel boundary: keep the 19-file zero-dependency engine fixed and ship companions as separate packages

- **Scope**: `architectural`
- **Status**: `accepted`
- **Linked Ticket**: `L-36`
- **Supersedes / Modifies**: `None`
- **Governed Files**: `PRODUCT.md`

## 1. Context & Spec Drift Trigger
The adoption plan adds a GitHub Action, an MCP server, and an agent benchmark. The structural invariants test pins the runtime kernel to exactly 19 files of at most 850 lines with zero runtime dependencies, and the largest module (install.mjs) is already at 839 lines. GitHub Marketplace only lists actions whose repository has action.yml at the root and contains no workflow files, which fmatar/sealit cannot satisfy because it runs its own quality gate and release workflows. Options compared: (a) grow the kernel and relax the 19-file and 850-line invariants, rejected because the small auditable kernel is a core security property and the subject of the planned external audit; (b) a monorepo with workspaces, rejected because it reintroduces a dependency graph and still conflicts with Marketplace rules for the Action; (c) separate repositories and packages that call the published CLI, chosen.

## 2. Decision
1) The kernel in .agent/scripts stays at 19 files, each at most 850 lines, with zero runtime dependencies; new kernel capabilities such as sealit check reuse existing modules (measure, config, cli-format, sealit-engine). 2) Companions ship separately and depend only on the published @sealit/cli at an exact version: fmatar/sealit-action (composite GitHub Action, Marketplace listing), @sealit/mcp (read-only MCP server exposing status, check, drift and explain tools, with no approve or sign tools), and fmatar/sealit-bench (benchmark tasks, runners and published data). 3) Companions never receive signing keys or approval powers; human checkpoints stay in the CLI. 4) The package.json export of ./lib/* is not a public interface; companions use only the CLI and its documented JSON output, and removing that export is a later contract change. 5) Companions pin @sealit/cli to an exact version published with npm provenance, and users reference the Action by full commit SHA. 6) The Action and the MCP check tool run repository test and mutation code, so they are read-only for the audit store but not free of side effects: the Action runs only on pull_request events with a read-only token and no secrets, never on pull_request_target, and falls back to the job summary when it cannot comment on fork pull requests. 7) CI-signed attestations (GitHub OIDC and Sigstore, issued by the CI workflow itself) attest the CI run, not human approval; they never replace the human SSHSIG signature on a Level 3 receipt.

## 3. Consequences & Reversal Criteria
The kernel keeps its audit surface and supply-chain posture. Companions need their own release process, version pinning and compatibility tests against CLI releases, and a breaking CLI change must be coordinated across repos. Reversal: if a companion needs logic that cannot be expressed through the public CLI and JSON output, add a documented CLI subcommand first rather than importing kernel internals.
