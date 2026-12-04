# AGENTS.md

## 代码库归你

This codebase is yours: what it's for and how it's built are your call, and you'll keep building on it.

本文件只保留自动化检查（`pnpm lint` / `typecheck` / 测试 / `PR rules`）无法覆盖的安全闸门、发布纪律与判断性约定。

## 安全与发布闸门

- **生产发布**：合并 `main` 不自动上线，由 Nain 决定何时发布；仅通过 `scripts/release.sh [--include <sha>]` 触发或复用流水线，不裸跑 `gh workflow run deploy.yml`。手工改生产服务器或生产数据须 Nain 批准；查生产问题默认只读，规则见 [prod-readonly.md](docs/agents/prod-readonly.md)，发布与回滚流程见 [release.md](docs/agents/release.md) 与 [image-release.md](docs/deploy/image-release.md)。
- **数据库迁移**：已在测试库或生产库应用过的迁移不得改号或挪位；破坏性迁移（`DROP TABLE` / `DROP COLUMN` / `TRUNCATE`）合并前须核对关联 Issue/ADR 的留存期与最早可发布时间，并在 PR「怎么回滚」写明数据核验结论。
- **测试环境**：推 `test` 一律用 `scripts/test-sync.sh [工作分支...]`，不在 `test` 直接改代码，也不手工 `git push origin HEAD:test`。前端发布只用 `scripts/pages-release.sh muvloom|test|admin`。灵感图只传 `cms-r2.deepclick.com`。
- **子 Agent 模型配置**：开始任务前若 `~/.cursor/rules/pstack-models.mdc` 存在，须完整读取并作为子 Agent 角色模型配置；缺失或不可用时如实说明，不擅自降级。

## 提交与验证

- 提交前执行：`pnpm exec biome check --write . && pnpm lint`、`pnpm typecheck`，以及改动包的定向 `pnpm test`（Bun 数据库测试加 `--filter <片段>`，勿直接 `bun test <过滤词>` 多文件同进程运行）。
- 存在 `~/.config/test-guard/constrained` 时，全量测试、构建或重任务交远端（`python3 scripts/cloud-test.py submit` 或 CI），勿设 `CI=1` 绕过守卫。
- **只 `git add` 明确改动的文件**（勿 `git add -A`）；Conventional Commits，单次提交只做一件事。
- CI 全绿且评审意见处理完后，按 [REVIEW.md](REVIEW.md) 与 [PR 模板](.github/pull_request_template.md) 直接 squash merge（中文说明）；合并后仅处于待发布状态。改到模型调用/定价/计费须写清成本与结算影响；改到登录/支付/生成关键流程须附测试环境走通证据。

## 界面文案与层级判断

改 Web / Admin 界面前先读 [apps/web/DESIGN.md](apps/web/DESIGN.md)、[admin-design-system.md](docs/design/admin-design-system.md) 与 [icon-buttons.md](docs/design/icon-buttons.md)：

- 去掉不必要的二级标签和解释型文案，靠字号、字重与留白表达层级；遮住辅助文案仍能完成核心操作就删掉它。
- 沿用现有视觉风格，不泛化成通用模板。

## 领域入口

- 领域术语与架构决定：[CONTEXT.md](CONTEXT.md)、[GLOSSARY.md](GLOSSARY.md)、`docs/adr/`、[docs/state-machines/](docs/state-machines/README.md)。
- 各 app 内部约定：`apps/bff/AGENTS.md`、`apps/web/AGENTS.md`、`apps/website/AGENTS.md`（根目录与各 app 的 `CLAUDE.md` 仅为 `@AGENTS.md` 指针）。
- 需求与 Issue：`Muluk-m/ai-image-playground`（见 [issue-tracker.md](docs/agents/issue-tracker.md) 与 [ROADMAP.md](docs/ROADMAP.md)）。
