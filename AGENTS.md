# AGENTS.md

本文件只保留自动检查（`pnpm lint`、`pnpm typecheck`、测试、`PR rules`）管不到的护栏和判断。各 app 的约定在 `apps/*/AGENTS.md`。

## 代码库归你

This codebase is yours: what it's for and how it's built are your call, and you'll keep building on it.

## Agent 模型配置

- 要委派子 Agent 时，若 `~/.cursor/rules/pstack-models.mdc` 存在，先读它，作为子 Agent 的角色模型与推理预算配置（Codex 会话也须显式读取）；它只约束已获准的子 Agent 调用，不改变主会话模型或委派权限。
- 配置缺失时说明未加载；配置的模型不可用时说明限制，不擅自降级。

## 合并与发布（需 Nain 同意）

- **合并前须 Nain 同意。** CI 全绿、评审意见处理完，只代表可以请 Nain 合并；没有 Nain 的明确同意不 merge，也不打发布标签。合并说明用中文，用 squash merge。
- **生产发布由 Nain 决定。** 合并 `main` 不自动上线；Nain 说发布（或回滚）后，只用幂等入口 `scripts/release.sh [--include <sha>]` 触发或复用进行中的发布，不裸跑 `gh workflow run deploy.yml`，不绕过流水线。绕过流水线、手工改生产服务器或生产数据须 Nain 批准，审批表、上线核对与回滚见[发布手册](docs/agents/release.md)与[部署手册](docs/deploy/image-release.md)；发布后按手册冒烟，验收 API、登录和业务数据后才报告完成。
- **生产默认只读。** 查生产问题能做和禁止做的操作见[生产只读排查](docs/agents/prod-readonly.md)；生产库不能自己查，写操作一律等 Nain 批准。
- **前端发布**只用 `scripts/pages-release.sh muvloom|test|admin`，不要直接调底层 `scripts/pages-deploy.sh`（漏掉分支参数曾把未合并分支发到生产）。
- **测试环境**：用户要求时才同步到 `test` 并部署测试环境。推 `test` 一律用 `scripts/test-sync.sh [工作分支...]`，不手工 `git push origin HEAD:test`，不在 `test` 上直接改代码，见[测试环境手册](docs/deploy/test-environment.md)。测试验收不代表获准上生产。
- **CLI 发布**按 [CLI 发布](docs/agents/cli-release.md)：版本号只有一个来源，发版须改齐清单里的几处；`cli-vX.Y.Z` 标签只打在已合并（经 Nain 同意）的提交上。
- 不得强停在途执行器；迁移须兼容新旧版本。灵感库维护按[灵感库维护手册](docs/deploy/inspiration-maintenance.md)，灵感图只传 `cms-r2.deepclick.com`。灾备见 [R2 按需冷恢复](docs/deploy/cold-recovery.md)。

## 数据库迁移

- **已在测试库或生产库应用过的迁移不改号、不挪位，新加一条。** 改 `packages/db/drizzle` 的编号或顺序前，先确认两个库的 `drizzle.__drizzle_migrations` 已应用到哪一条（生产库请 Nain 查或看发布日志）；drizzle 按时间戳判断，改号会被跳过或重复执行（2026-10-27 测试环境发布因此中断过）。带迁移的 PR 按时间戳先后合并。
- **破坏性迁移（`DROP TABLE` / `DROP COLUMN` / `TRUNCATE`）合入前必须过留存与时间闸门。** 先核对关联 Issue / ADR 的保留期与「最早可发布时间」，并通过 Admin 或请 Nain 核验生产目标表/列是否还有需保留的数据与可恢复副本；未到日期或未在 PR「怎么回滚」写明核验结论前，CI 全绿也不得合并或发布（2026-11-25 #2033 提前删掉 `server_logs` 即因此发生）。

## 计费、支付与密钥

- **改到计费、支付、结算路径（清单见 `scripts/cost-impact.mjs` 的 `COST_PATHS` 与 `scripts/pr-rules.mjs` 的 `CRITICAL_FLOWS`「支付计费」）的 PR，须 Nain 审批后才能合并**（`.github/CODEOWNERS` 由 `scripts/codeowners.mjs` 从这两份清单生成，`pnpm lint` 校验一致），并在标题或正文标明「涉及结算」、在汇报里重点提示。清单外的成本改动同样要写、同样要标出来。
- **成本与影响**：改到模型调用、供应商切换、定价、额度、计费，或任何会改变推理成本的改动，PR「成本与影响」写清改了什么、对成本的影响，不能只写「不涉及」「无」。
- **关键流程证据**：改到注册/登录、支付/计费、生成流程的 PR，附测试账号在 https://test.muvloom.online 走通的截图或录屏（写明账号类型、环境、提交 SHA）；只改类型或重构的勾「不涉及」并写清理由。冒烟脚本和云端测试不走真实登录、付款或生成，不能代替证据。
- `packages/db/src/schemas/billing.ts`、`packages/db/drizzle-billing/` 是计费表结构与迁移；`apps/bff/src/modules/execution/task-transitions.ts` 里和积分结算写在一起的边不要顺便改。商业能力由运行时 `operator-config` 控制（`billing:credits` 默认关闭），见 [ADR 0034](docs/adr/0034-modular-monolith-and-single-repo.md) 与[私有 overlay（已退役）](docs/agents/private-overlay.md)。
- **密钥不进仓库、不进日志、不进证据。** 上游 key 只在 BFF 进程 env 里，前端不构造服务商鉴权 header；运营收款码与客服二维码留在私有对象存储；PR 证据、截图、汇报里不能出现密码、验证码、token、Cookie 或真实用户数据。
- 安全扫描（已定）：CodeQL 只报告不拦合并，落在本 PR 改动上的高危告警按严重处理；不用 Dependabot；第三方 action 按 commit SHA 固定（`pnpm lint` 检查）。

## 提交、验证与评审

- 提交前：`pnpm exec biome check --write . && pnpm lint`、`pnpm typecheck`、改动包的 `pnpm test`（Bun 数据库测试用 `--filter <路径片段>` 收窄，不要 `bun test <过滤词>` 一次跑多个文件）。任一项不过就不合并、不发布。
- 存在 `~/.config/test-guard/constrained` 时，全量测试、构建或重任务交远端（`python3 scripts/cloud-test.py submit` 或 CI，见[云端测试](docs/agents/cloud-tests.md)），不要设 `CI` 绕过守卫；云端不可用不擅自回退本机。
- **只 `git add` 明确改动的文件**（不要 `git add -A`，工作区常有 `.env.local`、`out.png`）；Conventional Commits，一件事一个 commit。
- 开 PR 前：跑完上面的检查和改动涉及的构建，结果写进 PR「怎么测的」；界面改动附测试环境截图并对照 [apps/web/DESIGN.md](apps/web/DESIGN.md)。PR 按 [PR 模板](.github/pull_request_template.md) 写中文说明。
- 合并前的评审：CI 全绿，并处理完一次 AI 评审的有效意见。主评审用 `/review`（AI Code Review，目标为 `main` 的 PR 会自动跑），`@codex review` 按需再用。作者与评审最多来回 3 轮，3 轮后仍有严重问题就停下交给 Nain；每轮怎么处理的写进 PR「评审处理记录」。
- `PR rules`（Danger，`scripts/pr-rules.mjs`）不是必需检查，红了要么补齐，要么写明理由交 Nain 决定。

## Review guidelines

- Codex 评审本仓库 PR 时，按 [REVIEW.md](REVIEW.md) 的「输出格式」写意见（`[严重|一般] 文件:行号`，旧问题标 `[既有问题]` 放最后）。
- 什么算严重以 REVIEW.md「什么算严重」为准（含 CodeQL 高危告警、只修症状没修根因的 bug 修复）；`[P0]`/`[P1]` 对应严重，`[P2]` 对应一般。
- REVIEW.md「可以跳过的文件」里列的不逐行评；「不要挑的」里的风格问题不提。

## 测试约定

- 测试位置与框架（后端 `bun:test`、前端 Vitest、放 `src/__tests__/`）由 `scripts/check-agent-invariants.mjs` 检查；后端用 Bun 是因为数据库与对象存储客户端依赖 Bun runtime。
- 外部网络与上游 API 必须 mock；PostgreSQL 集成测试需要 `TEST_DATABASE_URL`，未设置会直接失败。

## 界面文案与层级

改 Web / Admin 界面前先读 [apps/web/DESIGN.md](apps/web/DESIGN.md)、[后台设计规范](docs/design/admin-design-system.md)与[图标按钮与提示规则](docs/design/icon-buttons.md)：

- 去掉不必要的二级标签和解释型文案，用字号、字重和留白表达层级；遮住辅助文案新用户仍能完成核心操作，就删掉它。
- 沿用产品现有的具体视觉风格，不做成泛泛的「现代简洁」。

## 领域与流程入口

- 领域术语与架构决定：[CONTEXT.md](CONTEXT.md)、[GLOSSARY.md](GLOSSARY.md)、`docs/adr/`；生命周期用 `packages/shared/src/state-machine.ts` 的 `defineMachine`，新生命周期先补表和测试再改写入，见 [docs/state-machines/](docs/state-machines/README.md)。
- 能力只能由 BFF 求值，前端读 `/api/capabilities`，不要把能力写回 `runtime-config.json`。
- Issue 与 spec 在 GitHub Issues（[issue-tracker.md](docs/agents/issue-tracker.md)，标签见 [triage-labels.md](docs/agents/triage-labels.md)，领域文档约定见 [domain.md](docs/agents/domain.md)），路线图在 [docs/ROADMAP.md](docs/ROADMAP.md)。复杂改动的完成标准：关键决策记进 `CONTEXT.md` 与 `docs/adr/`，跨会话的活写成带验收标准的 GitHub Issue（可借助本机 ask-matt 技能包）。不用 openspec。
