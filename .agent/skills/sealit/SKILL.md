---
name: sealit
description: "1:1 router for /sealit CLI commands: init, doctor, config, hooks, protect, ci-workflow, skill-audit, begin, status, drift, adr, test, coverage, mutation, exemption, gate, review, pr-body, receipt, verify, audit, end."
disable-model-invocation: true
---

# Universal Command Router (`sealit`)

## When to use / When NOT to use
- **Use when** the user explicitly invokes `/sealit <command> [args]` for a single CLI operation.
- **Not for** autonomous multi-step feature or bug delivery across a branch and PR (call the `sealit-flow` skill instead).

## Kernel check
Check whether `.agent/sealit-config.json` exists in the repository:
- **Present**: run the mapped `node .agent/scripts/sealit-engine.mjs <command>` line below.
- **Absent**: `/sealit init [flags]` and `/sealit doctor` execute via `npx --yes @sealit/cli <init|doctor> [flags]`; any other subcommand stops and offers `/sealit init` to initialize the Proof Kernel in this repository.

## Command Mapping (`1:1` to `sealit-engine.mjs`)

| Chat Command | CLI Execution |
| :--- | :--- |
| `/sealit init [flags]` | `node .agent/scripts/sealit-engine.mjs init [--sshsig] [--ssh-key <pub>] [flags]` |
| `/sealit doctor` | `node .agent/scripts/sealit-engine.mjs doctor` |
| `/sealit doctor fix` | `node .agent/scripts/sealit-engine.mjs doctor --fix` |
| `/sealit config check` | `node .agent/scripts/sealit-engine.mjs config check` |
| `/sealit hooks install` | `node .agent/scripts/sealit-engine.mjs hooks install` |
| `/sealit protect [branches...]` | `node .agent/scripts/sealit-engine.mjs protect [branches...] [--approvals <n>] [--no-admins]` |
| `/sealit ci-workflow [flags]` | `node .agent/scripts/sealit-engine.mjs ci-workflow [--provider github\|gitlab] [--force]` |
| `/sealit skill-audit` | `node .agent/scripts/sealit-engine.mjs skill-audit` |
| `/sealit begin <#id-or-title>` | `node .agent/scripts/sealit-engine.mjs begin --checkout` (`--issue <id>` or `--title "<desc>"`; supports `--type <feat\|fix\|hotfix\|chore\|docs\|refactor>`, `--branch <name>`, `--base <branch>`, `--worktree <dir>`) |
| `/sealit status` | `node .agent/scripts/sealit-engine.mjs status` |
| `/sealit drift` | `node .agent/scripts/sealit-engine.mjs drift` |
| `/sealit adr <create\|list\|decide>` | `node .agent/scripts/sealit-engine.mjs adr <subcommand> [flags]` |
| `/sealit test` | `node .agent/scripts/sealit-engine.mjs test --affected-only` |
| `/sealit coverage` | `node .agent/scripts/sealit-engine.mjs coverage` |
| `/sealit mutation` | `node .agent/scripts/sealit-engine.mjs mutation` |
| `/sealit exemption <list\|add>` | `node .agent/scripts/sealit-engine.mjs exemption <subcommand> [flags]` |
| `/sealit gate` | `node .agent/scripts/sealit-engine.mjs gate` |
| `/sealit review` | Dispatch `sealit-gate` (`review plan` -> spawn two isolated read-only subagents -> `review record`) |
| `/sealit pr-body` | `node .agent/scripts/sealit-engine.mjs pr-body` |
| `/sealit receipt` | `node .agent/scripts/sealit-engine.mjs receipt` |
| `/sealit verify` | `node .agent/scripts/sealit-engine.mjs verify` |
| `/sealit audit <verify\|reindex\|checkpoint\|merge-driver>` | `node .agent/scripts/sealit-engine.mjs audit <verify\|reindex\|checkpoint\|merge-driver> [flags]` |
| `/sealit end [id]` | `node .agent/scripts/sealit-engine.mjs end [--issue <id>]` |

## Receipt Signing Walkthrough (`init` / `doctor`)
- **OpenSSH `SSHSIG` (recommended, zero shared CI secret)**: Commit team public keys in `.agent/allowed_signers` (`@handle ssh-ed25519 ...`) via an accepted architectural ADR, and sign locally with `SEALIT_SIGNING_KEY` or `git config gpg.format ssh && git config user.signingkey <path>`. CI verifies directly against `origin/<base>:.agent/allowed_signers`.
- **`HMAC-SHA256` (default bootstrap)**: First-time local `sealit init` generates an untracked `0600` `.agent/.receipt-key`; upload it as CI secret `SEALIT_RECEIPT_KEY` (e.g., `tr -d '\r\n' < .agent/.receipt-key | gh secret set SEALIT_RECEIPT_KEY` on GitHub Actions, or masked variable `SEALIT_RECEIPT_KEY` on GitLab/Bitbucket). On an already-adopted repo where `doctor` reports `Receipt Key: none`, load the team's shared `SEALIT_RECEIPT_KEY` into `.agent/.receipt-key` or `.env` rather than overwriting the CI secret. Never print or log key material in chat.

## Confirm with user before
- Running `doctor --fix` when only a read-only check was requested, `init --global`, `init --force`, `ci-workflow --force`, or `protect` (modifies remote GitHub branch protection).
- Approving an ADR (`adr decide --status approve`), adding a mutant exemption (`exemption add`), or signing an approving merge receipt (`receipt` / `review record --verdict approve`).

## Done when
The mapped `sealit-engine.mjs` command exits `0` and its output is reported concisely.
