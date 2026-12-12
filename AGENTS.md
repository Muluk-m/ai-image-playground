# AGENTS.md

- **Verification**: Before finishing, run `pnpm exec biome check --write . && pnpm lint`, `pnpm typecheck`, and targeted package `pnpm test` (pass `--filter <pattern>` for Bun DB tests; never run `bun test <pattern>` across multiple files in one process).
- **Constrained host**: When `~/.config/test-guard/constrained` exists, run targeted tests locally and offload full suites/builds to `python3 scripts/cloud-test.py submit` or CI; never set `CI=1` to bypass the guard.
- **Git & PR**: `git add` only explicitly modified files (never `git add -A`); use Conventional Commits, one concern per commit. Merge via squash merge with Chinese summary once CI is green and [REVIEW.md](REVIEW.md) issues are resolved.
- **Safety gates**: Production deploys (`scripts/release.sh`), destructive DB migrations (`DROP TABLE`/`DROP COLUMN`/`TRUNCATE`), and manual prod server/data changes require Nain's approval and retention-period verification (see [release.md](docs/agents/release.md) & [prod-readonly.md](docs/agents/prod-readonly.md)). Push `test` only via `scripts/test-sync.sh`; publish Pages only via `scripts/pages-release.sh`.
- **Subagent models**: If `~/.cursor/rules/pstack-models.mdc` exists, read it before delegating subagents and never silently downgrade unavailable models.
