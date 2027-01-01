<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/logo-light.svg" />
    <img alt="sealit" src="./docs/logo-light.svg" width="228" height="76" />
  </picture>

  <p><strong>Sealit catches when your AI agent fakes its tests.</strong></p>

  <p>
    <a href="https://www.npmjs.com/package/@sealit/cli"><img src="https://img.shields.io/npm/v/@sealit/cli.svg?label=%40sealit%2Fcli&color=dc2626" alt="@sealit/cli on npm" /></a>
    <a href="https://github.com/fmatar/sealit/actions/workflows/sealit-quality-gate.yml"><img src="https://github.com/fmatar/sealit/actions/workflows/sealit-quality-gate.yml/badge.svg" alt="Sealit Quality Gate" /></a>
    <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D22.0.0-0d9488.svg" alt="Node >= 22" /></a>
    <a href="./package.json"><img src="https://img.shields.io/badge/dependencies-0-1e293b.svg" alt="Zero Dependencies" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache_2.0-475569.svg" alt="License: Apache-2.0" /></a>
  </p>

  <p><img src="./docs/demo.svg" alt="Sealit catching an assertion-free AI test with sealit check" width="840" /></p>
</div>

---

AI coding agents routinely write tests that execute every line (`100%` line coverage, `npm test` green) without asserting the result. **Sealit** mutates only the lines a pull request changed and flags tests that pass even when the code's behavior is flipped—across **JavaScript/TypeScript**, **Python**, **Go**, **Rust**, and **Java** with **zero runtime dependencies**.

## 1. Add One Line to GitHub Actions (Zero Config)

```yaml
# .github/workflows/sealit-check.yml
name: Sealit Check
on: [pull_request]
permissions:
  contents: read
  pull-requests: write
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: fmatar/sealit-action@v1
        with:
          fail-on: survived # or: none (sticky PR comment only)
```

Or run it locally right now on any Git branch—no config, no session, no hooks, no keys:

```bash
npx --yes @sealit/cli check
```

## 2. Adopt One Level at a Time

Start with a zero-setup PR check and opt into stronger guarantees only when your team needs them:

| Level | Name | What you install | What you get |
| :---: | :--- | :--- | :--- |
| **0** | **Check** | `fmatar/sealit-action@v1` or `npx --yes @sealit/cli init --level check` | Changed-line coverage & mutation check as a sticky PR comment or required status |
| **1** | **Agent rules** | `npx --yes @sealit/cli init` (`--level agent`, default) | Skills + Claude Code `Stop` / `PreToolUse` hooks & Cursor rules (never blocks commits) |
| **2** | **Drift guard** | `npx --yes @sealit/cli upgrade --level drift` | Spec, dependency, and API contract changes require a signed decision record (ADR) |
| **3** | **Proof** | `npx --yes @sealit/cli init --level proof` | Trunk-first protected branches, receipt-free docs PRs, two independent reviews, and human-signed SSHSIG merge receipts |

Full guides, polyglot recipes, and trust model: **[sealit.dev](https://sealit.dev)**

## 3. CLI Quick Reference (`npx @sealit/cli <command>`)

| Command | What it does |
| :--- | :--- |
| `check` | Zero-config changed-line coverage & mutation check (`--format text\|json\|markdown`, `--fail-on survived\|coverage\|any\|none`, `--budget`, `--max-mutants`) |
| `init` | Adopt Level `0..3` (`--level check\|agent\|drift\|proof`, default `agent`; `--uninstall` cleanly removes Sealit files and hooks) |
| `doctor` | Audit Node/Git versions, config, layer rules, hooks, CI workflow, signing key, skills, and audit history (`--fix` repairs in place) |
| `begin` / `end` | Start or close an isolated branch or linked git worktree session |
| `drift` / `adr` | Check spec, dependency, contract, and layer rule alignment; create and cryptographically sign ADRs in `docs/adr/` |
| `gate` | Run drift, secret scan, lint, build, tests, diff coverage, and diff mutation in one pass |
| `review` | Generate two independent review briefs (`review plan`) or record approval and seal a merge receipt (`review record --commit`) |
| `receipt` | Sign a standalone `SSHSIG` or `HMAC-SHA256` merge receipt into `refs/notes/sealit` (`--notes`) or `docs/audit/records/` (and legacy `docs/AUDIT_CHAIN.jsonl`) |
| `verify` | Verify `refs/notes/sealit`, `docs/audit/records/` (and legacy `docs/AUDIT_CHAIN.jsonl`), or attestation merge receipts for `HEAD` or `--sha` |
| `upgrade` | Step up adoption levels (`--level <0..3>`) or refresh vendored `.agent/scripts`, skills, hooks, and CI workflow while preserving `.agent/sealit-config.json` |

## Documentation & License

- **Documentation & Recipes**: [sealit.dev](https://sealit.dev)
- **Product Spec & ADR Index**: [PRODUCT.md](./PRODUCT.md) · **Glossary**: [GLOSSARY.md](./GLOSSARY.md)
- **Contributing**: [CONTRIBUTING.md](./CONTRIBUTING.md) · **LLM Map**: [llms.txt](./llms.txt) · **License**: [Apache-2.0](./LICENSE)
