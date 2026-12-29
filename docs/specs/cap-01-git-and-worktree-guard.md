# CAP-01: Git Flow, Linked-Worktree Hygiene & 4-Layer Guard

- **Capability ID**: `CAP-01`
- **Governing Modules**: `.agent/scripts/lib/io.mjs` (Ring 0), `.agent/scripts/lib/git.mjs` (Ring 0), `.agent/scripts/lib/hooks.mjs` (Ring 2), `.agent/scripts/lib/guard.mjs` (Ring 2), `.agent/scripts/lib/adopt.mjs` (Ring 2)
- **Enforced Invariants**: `INV-01`, `INV-02`, `INV-04`

## 1. Inputs
- Git repository root or linked `git worktree` working directory (`git rev-parse --git-common-dir` for hooks, `--show-toplevel` for working tree).
- Local session manifest `.agent/.sealit-session.json` and branch target (`main`, `develop`, or feature/fix/chore branch).

## 2. Domain Rules
1. **Protected Branch Lock (`INV-01`)**: Direct commits, merges without a Stage 7 receipt, and pushes to `main` or `develop` fail closed across `pre-commit`, `pre-merge-commit`, and `pre-push` hooks.
2. **Active Session & Worktree Base Binding (`INV-02`)**: Commits on non-protected branches require `.agent/.sealit-session.json` with `branch` matching `HEAD`. `beginSession` supports `--worktree <dir>` and optional `--base <branch>` (validated with `check-ref-format --branch` and commit resolution) so parallel vertical-slice worktrees branch from and diff against an integration or feature branch cleanly across `git >= 2.38`.
3. **Git Plumbing & Case-Exact Tree Paths (`ADR-020`)**: Authoritative verification reads immutable commit objects via `git >= 2.38` plumbing (`diff-tree`, `ls-tree -z`, `cat-file --batch`) with zero pathspecs, comparing tree paths case-exactly and rejecting non-`100644` modes (symlinks, gitlinks, executables) from `docs-only` classification. All `git` subprocess calls sanitize `GIT_*` environment variables (`cleanGitEnv`) and pass `-C <repoRoot> -c core.quotepath=false`.
4. **Docs-Only vs Code Classification & Per-Ref Pre-Push**: Diffs are deterministically classified into `docs-only` or `code`; governance files (`PRODUCT.md`, `docs/PRD.md`, `docs/SRS.md`, `docs/specs/*`, `docs/adr/*`, `docs/AUDIT_CHAIN.jsonl`, `docs/audit/**`, `docs/audit-archive/**`) and dependency/contract manifests never classify as `docs-only`. `pre-push` evaluates each pushed `refs/heads/*` commit range independently (allowing tag pushes and failing closed on unreadable stdin).
5. **Marker-Delimited Hook Chaining, Branch Protection Defaults & Fork PR Import (`ADR-030`, `ADR-033`, `ADR-037`)**: `installHooks` injects or updates `# SEALIT-HOOK:START (<subcommand>)`..`# SEALIT-HOOK:END (<subcommand>)` blocks without clobbering pre-existing shell hooks, refuses mutating global `core.hooksPath` directories outside the repository or inlining shell into non-shell shebang hooks, chains Husky v9 into tracked `.husky/` instead of `.husky/_`, and resolves repository root via `git rev-parse --show-toplevel` when invoked from subdirectories. `PROTECTED_BRANCHES` matching is case-insensitive (`Main`/`Develop`), self-referential `--base` is rejected, `pre-push` scans non-ancestor `refs/tags/*` pushes, and `pre-merge-commit` verifies the staged merge index's audit store (`docs/audit/records/` and `docs/AUDIT_CHAIN.jsonl`). `applyBranchProtection` (`sealit protect`) defaults `required_status_checks.strict` to `false` (`--strict` opt-in) so parallel sealed branches merge without redundant re-gates, and `importForkPullRequest` (`sealit fork-pr <pr-number>`) fetches external `refs/pull/<n>/head` or `refs/merge-requests/<n>/head` into a governed same-repo branch and session without shell interpolation.

## 3. Outputs & Acceptance Criteria
- SHA-256 verified hooks installed under `resolveGitHooksDir(repoRoot)/{pre-commit,pre-merge-commit,pre-push,post-merge}` with `0755` permissions.
- `verifyMergeGuard` verifies exact `HEAD`, post-receipt `AUDIT_CHAIN.jsonl` commit, Squash `treeSha`, and 2-parent clean `--no-ff` merges while blocking evil merges.
