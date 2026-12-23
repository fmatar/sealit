# CAP-02: Schema-Validated Configuration & Shell-Free Command Execution

- **Capability ID**: `CAP-02`
- **Governing Modules**: `.agent/scripts/lib/io.mjs` (Ring 0), `.agent/scripts/lib/stack.mjs` (Ring 0), `.agent/scripts/lib/config.mjs` (Ring 0), `.agent/scripts/lib/git.mjs` (Ring 0), `.agent/schemas/sealit-config.schema.json`
- **Enforced Invariants**: `INV-02`, `INV-04`

## 1. Inputs
- `.agent/sealit-config.json` (version `0.1.0` schema, with transparent read/upgrade fallback from legacy `.agent/sdlc-config.json`) or polyglot repository manifests (`package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`, `pom.xml`, `build.gradle`).

## 2. Domain Rules
1. **Strict Config Schema & Threshold-Command Validation (`ADR-021`)**: Unknown keys at any level (exact parity with `.agent/schemas/sealit-config.schema.json`), out-of-range thresholds (`0..100`), numeric thresholds paired with `null`/missing commands (`commands.coverage` / `commands.mutation`), path-traversing `module.path` entries, or non-string/non-argv commands fail `config check`. Generic stack configs default `thresholds.diffCoverage` to `null`; legacy keys emit upgrade warnings and upgrade cleanly via `doctor --fix`.
2. **Zero Shell Interpolation & Lockfile Ownership (`INV-04`, `ADR-033`)**: `parseCommandArgv` parses strings or typed string argv arrays, rejects shell compound/redirection operators (`;`, `|`, `&`, `<`, `>`, `` ` ``, `$(`, `\n`, `\r`, `\0`) and direct shell interpreters (`sh`, `bash`, `zsh`, `cmd`, `powershell`, `env sh`), and executes via `execFileSync(..., { shell: false })` (resolving Windows `.bin/*.cmd` shims to their JS entries where available). `withFileLock` embeds a per-holder ownership token and uses serialized stale reclamation with `lstatSync` symlink safety.
3. **Smart Stack Discovery & Node >= 22 Compatibility (`ADR-028`, `ADR-030`, `ADR-035`)**: `detectStack` detects the lockfile package manager (`pnpm`, `yarn`, `bun`, `npm`), existing test directories (`tests/`, `test/`, `__tests__/`, `src/`), and installed coverage runners (`./node_modules/.bin/vitest`, `./node_modules/.bin/jest`, `./node_modules/.bin/c8`) before falling back to native `node --test --experimental-test-coverage` with `"tests/**/*.test.mjs"`, and defaults Rust coverage to portable `cargo llvm-cov --lcov --output-path coverage/lcov.info`. `detectWorkspaceModules` expands recursive globstar (`**`) patterns via BFS (skipping dotfiles, `node_modules`, and symlinks, bounded to depth 8 and 256 dirs). Shared `stableJson` and `globSegmentToRegex` utilities live in Ring 0 (`io.mjs`) to eliminate Ring 0/1/2 duplication. `DEFAULT_QUALITY_GATE_CHECK` defaults to `"Sealit Quality Gate & Merge Receipt Verification"` for new adopters, and `isEngineOwnerRepo` checks both package name and engine repository markers (`bin/sealit.mjs`, `.claude-plugin/plugin.json`, or `package.json` engine `bin`/`main`).

## 3. Outputs & Acceptance Criteria
- Deterministic `detectStack(repoRoot)` and `generateConfig(repoRoot)` across JavaScript/TypeScript, Rust, Go, Python, and Java/Kotlin manifests.
- `sealit config check` exits `0` on valid schemas and `1` with actionable field diagnostics on invalid schemas.
