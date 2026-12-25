# AGENTS.md

代码 Agent 在本仓库的工作约定；与通用习惯冲突时以本文件为准。改到某个 app 时再读该目录的 `AGENTS.md`。

This codebase is yours: what it's for and how it's built are your call, and you'll keep building on it.

## 项目概况

`ai-image-playground` 是 AI 生图工作台（线上产品名 Muvloom），fork 自 [CookSleep/gpt_image_playground](https://github.com/CookSleep/gpt_image_playground)。

| 目录 | 职责 |
| --- | --- |
| `apps/web` | 工作台。画布、已缓存产物与配置存 IndexedDB；Agent 对话以 BFF 的 PostgreSQL 为准，本地只留显示快照（预算见 `conversation-cache.config.json`） |
| `apps/website` | 官网与使用指南，构建期预渲染，和工作台合成一个发布目录 |
| `apps/bff` | 任务队列、账号、计费、Agent；`:37377`。API 与 worker 是两个进程 |
| `apps/admin` | 运维面板；`:37378`。数据库只读，写操作一律代理到 BFF |
| `packages/shared` | 跨 app 协议类型、状态机、runtime 配置 schema |
| `packages/db` | 表结构与迁移（主库 `drizzle/`，计费 `drizzle-billing/`） |

- 生成只走 BFF 的平台渠道，用户不能自填密钥。只部署 `apps/web/dist` 时没有平台渠道，生图不可用。
- 商业能力（计费、订阅、订单、邀请、飞书登录）由运行时 `operator-config` 控制，`billing:credits` 默认关闭。代码里的 `private-overlay` 只是沿用的接缝名，没有第二个仓库。收款码和客服二维码存私有对象存储，不入仓。
- 架构边界见 [ADR 0034](docs/adr/0034-modular-monolith-and-single-repo.md)，由 `scripts/check-arch-boundaries.ts` 检查，白名单只减不增。
- 生命周期用 [`state-machine.ts`](packages/shared/src/state-machine.ts) 的 `defineMachine`，先补转移表和测试再改写入，清单见 [docs/state-machines](docs/state-machines/README.md)。`task-transitions.ts` 里和积分结算写在一起的边不要顺便改。

### Runtime 配置

[`runtime-config.ts`](packages/shared/src/runtime-config.ts) 定义 schema。`runtime-config.json` 只放连接 BFF 之前必须知道的 `bff.enabled`、`bff.baseUrl` 和按前端 origin 精确匹配的 `bff.baseUrlsByOrigin`；文件缺失或无效时回退 `BAKED_DEFAULTS`（BFF 关闭）。能力只由 BFF 求值，前端读 `/api/capabilities`，读不到按全部关闭处理；不要把能力写进 runtime 配置。

## 按需读取

| 要做的事 | 先读 |
| --- | --- |
| 改 Web 界面 | [apps/web/DESIGN.md](apps/web/DESIGN.md) |
| 改 Admin 界面 | [后台设计规范](docs/design/admin-design-system.md) |
| 改按钮、图标操作、tooltip | [图标按钮与提示规则](docs/design/icon-buttons.md)（两端共用） |
| 合并、发布、回滚、上线核对 | [发布手册](docs/agents/release.md) |
| 查生产问题 | [生产只读排查](docs/agents/prod-readonly.md)，日志和链路用 `bun scripts/obs.ts` |
| 部署细节、域名、排空 | [部署手册](docs/deploy/image-release.md) |
| 测试环境 | [测试环境手册](docs/deploy/test-environment.md) |
| 灵感库上下架 | [灵感库维护手册](docs/deploy/inspiration-maintenance.md) |
| 远端跑测试 | [云端测试入口](docs/agents/cloud-tests.md) |
| Issue、标签、领域文档 | [issue-tracker](docs/agents/issue-tracker.md)、[triage-labels](docs/agents/triage-labels.md)、[domain](docs/agents/domain.md) |
| 产品方向 | [docs/ROADMAP.md](docs/ROADMAP.md)，对应 issue 带 `roadmap` 标签 |

## 界面文案与层级

- 去掉不必要的二级标签和描述，用布局、字号、字重和留白表达主次。
- 默认用户是专业用户，不写解释型文案。把辅助文案遮住，新用户仍能完成核心操作，就删掉它。
- 沿用产品现有的视觉风格，不做泛泛的「现代简洁」。

## 提交前检查

每次改完代码都要过这三项，任一不过就不合并、不发布：

1. `pnpm exec biome check --write .`，再 `pnpm lint` 确认 0 errors。`pnpm format` 不管 import 顺序，修 lint 不要用它。
2. `pnpm typecheck`。
3. 改动涉及的包的测试。

**重任务在远端跑。** 测试、typecheck、构建、全仓 lint 和 format 交给 CI（`python3 scripts/cloud-test.py submit`）、Codex Cloud 或 macmini2 的 `rmake`；本机只编辑和轻量调度。Cursor 用自身环境，已在 Cloud 里的任务直接执行，不再派发。云端不可用时不擅自回退本机。为远端检查可以先推工作分支；核对跑的是哪个 SHA，远端格式化产生的改动取回后要重新检查。

存在 `~/.config/test-guard/constrained` 的机器上，[`test-guard`](scripts/test-guard.ts) 会拒绝未指定文件的全量测试，并保证整机同时只有一组测试；不要设 `CI` 绕过。`.githooks/pre-push` 推送前对改动文件跑 biome、边界和迁移检查，以及受影响包的 typecheck（受限机器默认只跑 lint；`AIP_PRE_PUSH=full|skip` 可调）。

## 测试约定

- 测试放 `<app>/src/__tests__/`，目录结构与源码一致，命名 `*.test.ts(x)`。`vi.mock` 的相对路径从测试文件算起。
- BFF、Admin 后端和 `packages/db` 用 `bun:test`，前端用 Vitest；同一文件不混用。
- 数据库测试一个文件一个进程，跑包级 `pnpm test`（可加 `--filter <路径片段>`），**不要用 `bun test <过滤词>`**：env 和模块单例在导入时就定死，多个文件同进程会互相串库。需要 `TEST_DATABASE_URL`，没设会直接失败。Admin 的 `--filter` 只作用于 Bun 部分。
- 外部网络和上游 API 必须 mock，不依赖在线服务或宿主机固定文件；需要文件时用测试自建自删的临时目录。

## 提交规范

- Conventional Commits，scope 写 app，如 `feat(web): ...`。
- 只 `git add` 明确改动的文件，不用 `git add -A`。
- 一件事自己能跑通并验证过就提交，不相干的改动分开提交。

## 合并门槛

**默认做成能上生产的 PR 并直接合入。** `main` 只接受 PR squash 合并。CI 全绿、`/review` 与 `@codex review` 的有效意见处理完，就由 Agent 直接 squash merge，说明用中文，不用等 Nain 确认。Codex 30 分钟没回复可以继续，在 PR 里注明。用户说仅本地修改或暂不合并时照办。

**开 PR 之前（包括草稿）：**

1. 跑完「提交前检查」和涉及的构建（`pnpm --dir apps/web build`、`pnpm --dir apps/admin build` 或根目录 `pnpm build`），命令和结果写进「怎么测的」。
2. 改了界面就附测试环境截图并写明环境，本地截图不算；Admin 没有测试环境，附图并写明来源即可。`check-design.ts` 只查得出写成规则的部分，布局、层级和文案要对照 DESIGN.md 人工看。
3. 开一个不带本次上下文的子 Agent，只给 diff 和 [REVIEW.md](REVIEW.md) 复查，先处理完严重问题。没做就写明「未做子 Agent 复查」，此时必须等到 `@codex review` 的结果，不适用 30 分钟超时；一直没回就交给 Nain。

**评审**按 [REVIEW.md](REVIEW.md)，作者与 Codex 最多来回 3 轮，仍有严重问题就停下换方案或交给 Nain。每轮怎么处理的写进「评审处理记录」。

**`PR rules`** 按改动路径核对 PR 描述（`scripts/pr-rules.mjs`）。它不是必需检查；红了要么补齐，要么写明理由交给 Nain。

### 关键流程证据

改到注册/登录、支付/计费、生成（出图、出视频）的 PR，必须附测试账号在 https://test.muvloom.online 走通的截图或录屏，写明账号类型、环境和提交 SHA。路径清单见 `CRITICAL_FLOWS`，清单外的流程改动同样要附。流程行为没变时勾「不涉及」并写明具体理由。证据里不能有密码、验证码、token 或真实用户数据。冒烟脚本和云端测试不走真实登录、付款或生成，只能作补充。

### 成本与影响说明

会改变推理成本的改动（模型或供应商切换、调用次数、上下文、输出大小、限额、定价、计费）必须在 PR「成本与影响」和给 Nain 的汇报里写清改了什么、成本怎么变；动到结算或扣费的，在标题或正文标明「涉及结算」。路径清单见 `scripts/cost-impact.mjs`，清单外的同样要写。没写清不合并。

### 安全扫描

CodeQL 只报告、不拦合并；落在本 PR 改动上的高危告警按严重问题处理。不用 Dependabot；第三方 action 按 commit SHA 固定，升级时手动开 PR。这是决定，不是待办。

## 部署与灾备

- **合并不等于上线，何时发布由 Nain 决定。** 合并后在汇报里列出待发布的改动（`scripts/release-status.sh`）。Nain 说发布或回滚后，用 `scripts/release.sh --include <sha>`，它会自动去重和复用进行中的发布；不裸跑 `gh workflow run deploy.yml`，不绕过流水线。macmini2 手工发布只作应急。
- **上线后要冒烟。** 核对线上版本，再实测改到的功能：接口用只读请求，界面在浏览器里看，关键流程用测试账号。结果写进 PR 评论；不过就开修复或回滚 PR，合并后再发布一次。
- **交付不能停在本地。** 指定测试环境或明确暂不上生产时，推送后自动走 `scripts/test-sync.sh <工作分支>`，跟进 Deploy test，核对版本并实测。不把已推送或已触发当作完成；测试通过不代表获准上生产。
- **推 `test` 只用 `scripts/test-sync.sh`**，不手工推、不在 `test` 上改代码。唯一例外是脚本报合并冲突（退出码 3）：从 `origin/test` 建 relay worktree 解决，过 Web checks 后快进推送。测试环境有独立的数据库和 R2 桶。
- **前端发布只用 `scripts/pages-release.sh muvloom|test|admin`**，不直接调 `scripts/pages-deploy.sh`（漏掉分支参数会把未合并的代码发到生产）。企业域名与 muvloom 是同一个项目，共用后端，登录方式按 origin 决定；配置里的 `paid` 就是生产。
- VPS 只接收镜像，不安装依赖、不编译。不得强停在途执行器。
- 只有绕过流水线、手工改生产服务器或生产数据要 Nain 批准。
- 灾备是 [R2 按需冷恢复](docs/deploy/cold-recovery.md)，没有热备；恢复演练不等于完整灾备。

### 数据库迁移

- 迁移只追加，新迁移的 `when` 要晚于 main 上最大的一条，并兼容新旧两个版本的代码。带迁移的 PR 按时间戳先后合并。
- 已在测试库或生产库应用过的迁移不改号、不改名、不挪位，新加一条。改 `packages/db/drizzle` 的编号或顺序前，先对照 `meta/_journal.json` 和两个库的 `drizzle.__drizzle_migrations`；生产库请 Nain 查，或看发布日志里的迁移输出。
- `runMigrations` 遇到时间戳不晚于库中最新一条却没跑过的迁移会中止发布。核实后手工执行，再按 sha256 与 journal `when` 补一行记录；生产库上做要 Nain 批准。
- **破坏性迁移**（`DROP TABLE`、`DROP COLUMN`、`TRUNCATE` 等）合并前，必须核对关联 Issue / ADR 的留存期和「最早可发布时间」，经 Admin 或请 Nain 核验没有仍需保留的数据、且有可验证的恢复副本，结论写进 PR「怎么回滚」。回滚 SQL 只能重建空表，`pg-backup` 不能当历史归档。未到日期或没有核验结论，CI 全绿也不合并、不发布。

## 子 Agent 与工作流

- 用子 Agent 前，若 `~/.cursor/rules/pstack-models.mdc` 存在，先完整读取，按它设置角色模型与推理强度（优先于技能默认值）。它只约束已获准的子 Agent，不改主会话模型或委派权限。文件缺失或模型不可用时说明，不擅自降级或换用会话没提供的型号。
- 简单 bug 直接修，难查的走 `/diagnosing-bugs`。复杂改动走 `/grill-with-docs` → 需要时 `/prototype` → 跨会话的用 `/to-spec`、`/to-tickets` 拆到 GitHub Issue，再逐张 `/implement`；单会话能做完的直接 `/implement`。`docs/ROADMAP.md` 里的项从 `/grill-with-docs` 开始。
- 这些命令来自开发者本机的技能包，环境里没有时不要假装跑过，在交付说明里写明。不用 openspec。

## Review guidelines

- Codex 评审按 [REVIEW.md](REVIEW.md) 的「输出格式」写意见，旧问题标 `[既有问题]` 放最后。
- 严重程度以 REVIEW.md「什么算严重」为准；`[P0]`/`[P1]` 对应严重，`[P2]` 对应一般。
- 「可以跳过的文件」不逐行评，「不要挑的」不提。
