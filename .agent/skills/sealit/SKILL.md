---
name: sealit
description: "1:1 /sealit CLI router: check, init, upgrade, doctor, config, hooks, protect, ci-workflow, begin, fork-pr, status, drift, adr, test, coverage, mutation, gate, review, pr-body, receipt, verify, audit, end."
disable-model-invocation: true
---

# Universal Command Router (`sealit`)

## When to use / When NOT to use
- **Use when** the user explicitly invokes `/sealit <command> [args]` for a single CLI operation.
- **Not for** autonomous multi-step feature or bug delivery across a branch and PR (call the `sealit-flow` skill instead).

## Engine check
Check whether `.agent/sealit-config.json` exists in the repository:
- **Present**: run the mapped `node .agent/scripts/sealit-engine.mjs <command>` line below.
- **Absent**: `/sealit check [flags]`, `/sealit init [flags]`, and `/sealit doctor` execute via `npx --yes @sealit/cli <check|init|doctor> [flags]`; any other subcommand stops and offers `/sealit init` to set up the Sealit engine in this repository.

## Command Mapping (`1:1` to `sealit-engine.mjs`)

| Chat Command | CLI Execution |
| :--- | :--- |
| `/sealit check [flags]` | `node .agent/scripts/sealit-engine.mjs check [--base <ref>] [--format text\|json\|markdown] [--mutation auto\|on\|off] [--budget <s>] [--max-mutants <n>] [--fail-on survived\|coverage\|any\|none]` |
| `/sealit init [flags]` | `node .agent/scripts/sealit-engine.mjs init [--level check\|agent\|drift\|proof] [--uninstall] [--sshsig] [--ssh-key <pub>] [--hmac] [flags]` |
| `/sealit upgrade [flags]` | `node .agent/scripts/sealit-engine.mjs upgrade [--level <0..3>] [--force] [--no-adr]` |
| `/sealit doctor` | `node .agent/scripts/sealit-engine.mjs doctor` |
| `/sealit doctor fix` | `node .agent/scripts/sealit-engine.mjs doctor --fix` |
| `/sealit config check` | `node .agent/scripts/sealit-engine.mjs config check` |
| `/sealit hooks install` | `node .agent/scripts/sealit-engine.mjs hooks install` |
| `/sealit protect [branches...]` | `node .agent/scripts/sealit-engine.mjs protect [branches...] [--approvals <n>] [--strict] [--no-admins]` |
| `/sealit ci-workflow [flags]` | `node .agent/scripts/sealit-engine.mjs ci-workflow [--provider github\|gitlab] [--force]` |
| `/sealit skill-audit` | `node .agent/scripts/sealit-engine.mjs skill-audit` |
| `/sealit begin <#id-or-title>` | `node .agent/scripts/sealit-engine.mjs begin --checkout` (`--issue <id>` or `--title "<desc>"`; supports `--type <feat\|fix\|hotfix\|chore\|docs\|refactor>`, `--branch <name>`, `--base <branch>`, `--worktree <dir>`) |
| `/sealit fork-pr <n> [flags]` | `node .agent/scripts/sealit-engine.mjs fork-pr <n> [--remote origin] [--branch <name>] [--provider github\|gitlab]` |
| `/sealit status` | `node .agent/scripts/sealit-engine.mjs status` |
| `/sealit drift` | `node .agent/scripts/sealit-engine.mjs drift` |
| `/sealit adr <create\|list\|decide\|index>` | `node .agent/scripts/sealit-engine.mjs adr <subcommand> [flags]` |
| `/sealit test` | `node .agent/scripts/sealit-engine.mjs test --affected-only` |
| `/sealit coverage` | `node .agent/scripts/sealit-engine.mjs coverage` |
| `/sealit mutation` | `node .agent/scripts/sealit-engine.mjs mutation` |
| `/sealit exemption <list\|add>` | `node .agent/scripts/sealit-engine.mjs exemption <subcommand> [flags]` |
| `/sealit gate` | `node .agent/scripts/sealit-engine.mjs gate` |
| `/sealit review` | Dispatch `sealit-gate` (`review plan` -> spawn two isolated read-only subagents -> `review record`) |
| `/sealit pr-body` | `node .agent/scripts/sealit-engine.mjs pr-body` |
| `/sealit receipt` | `node .agent/scripts/sealit-engine.mjs receipt [--docs-only] [--notes] [--storage notes\|records\|both] [--commit]` |
| `/sealit verify` | `node .agent/scripts/sealit-engine.mjs verify` |
| `/sealit audit <verify\|migrate\|reindex\|checkpoint\|merge-driver>` | `node .agent/scripts/sealit-engine.mjs audit <subcommand> [flags]` |
| `/sealit end [id]` | `node .agent/scripts/sealit-engine.mjs end [--issue <id>]` |

## Receipt Signing Walkthrough (`init` / `doctor`)
- **OpenSSH `SSHSIG` (default when an SSH key exists, zero shared CI secret)**: `sealit init` scaffolds `.agent/allowed_signers` from your SSH public key (preferring hardware `sk-*` keys) and signs locally via `SEALIT_SIGNING_KEY` or `git config gpg.format ssh && git config user.signingkey <path>`. CI verifies directly against `origin/<base>:.agent/allowed_signers`.
- **`HMAC-SHA256` (`--hmac` fallback)**: When no SSH public key is present (or `--hmac` is passed), `sealit init` generates an untracked `0600` `.agent/.receipt-key`; upload it as CI secret `SEALIT_RECEIPT_KEY` (`tr -d '\r\n' < .agent/.receipt-key | gh secret set SEALIT_RECEIPT_KEY`). On an already-adopted repo where `doctor` reports `Receipt Key: none`, load the team's shared `SEALIT_RECEIPT_KEY` into `.agent/.receipt-key` or `.env` rather than overwriting the CI secret. Never print or log key material in chat.

## Confirm with user before
- Running `doctor --fix` when only a read-only check was requested, `init --global`, `init --force`, `ci-workflow --force`, or `protect` (modifies remote GitHub branch protection).
- Approving an ADR (`adr decide --status approve`), adding a mutant exemption (`exemption add`), or signing an approving merge receipt (`receipt` / `review record --verdict approve`).

## Done when
The mapped `sealit-engine.mjs` command exits `0` and its output is reported concisely.
