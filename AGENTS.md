# AGENTS.md

本文件是代码 Agent 的工作约定。本仓库有不少与通用 monorepo 习惯不同的做法，遇到分歧以本文件为准。

## 代码库归你

This codebase is yours: what it's for and how it's built are your call, and you'll keep building on it.

## Agent 模型配置

- 开始任务前，若 `~/.cursor/rules/pstack-models.mdc` 存在，必须完整读取，作为子 Agent 的角色模型与推理预算配置；该用户配置优先于 pstack 技能默认值，Codex 会话也须显式读取。
- 配置仅约束已获准的子 Agent 调用，不改变主会话模型或委派权限。模型与推理强度通过当前工具支持的独立参数传入。
- 配置缺失时说明未加载用户配置；配置的模型不可用时说明限制，不擅自降级。始终只使用当前会话明确提供的型号。

## 部署与灾备

- **生产：Pages + VPS，合并 main 不自动上线，由 Nain 决定何时发布；发布一律经 GitHub Actions（`.github/workflows/deploy.yml`，`workflow_dispatch`，默认 `mode=incremental` 只发有改动的部分，并在拿到发布锁后自动推进到最新已通过 `Web checks` 的 `main` 提交，`pin_sha=true` 可锁死触发提交）：镜像在 Actions 构建、经私有 GHCR 按 digest 拉到 VPS；只更新共享 muvloom 后端，再按需发布一个多域名 muvloom Pages 项目和 Admin（见[发布手册](docs/agents/release.md)「三」）。企业域名与 muvloom 共用前后端，登录方式按 origin 决定。多 Agent 并行时，会话只在 Nain 说发布（或回滚）时通过幂等入口 `scripts/release.sh [--include <sha>]` 触发或搭便车复用进行中的发布，不裸跑 `gh workflow run deploy.yml` 也不绕过流水线；macmini2 构建的手工发布仅作应急。** VPS 只接收镜像，不安装构建依赖或编译。提交通过 PR/main CI，使用独立检出、既有构建锁和发布锁。
- 前端单项目多域名、后端发布、排空、回滚与验收按[部署手册](docs/deploy/image-release.md)。不得强停在途执行器；迁移须兼容新旧版本。验收 API、登录和业务数据后才报告完成。
- **改迁移编号前先查两个库已经跑过哪些迁移。** 重新编号、改名或调整 `packages/db/drizzle` 的顺序之前，先确认测试库和生产库的 `drizzle.__drizzle_migrations` 已应用到哪一条，与 `meta/_journal.json` 的 `when` 对照：drizzle 按时间戳判断哪些还没跑，已应用的迁移被改号或挪位，会被跳过或重复执行（2026-10-27 测试环境发布因此中断过）。生产库不能自己查（见[生产只读排查](docs/agents/prod-readonly.md)），请 Nain 查或看发布日志里的迁移输出；已在任一库应用过的迁移不改号，新加一条。带迁移的 PR 按时间戳先后合并：`runMigrations` 发现时间戳不晚于库中最新一条却没跑过的迁移会直接报错、中止发布，不再被 drizzle 静默跳过；真遇到时，核实后手工执行报出的迁移，再按它的 sha256 与 journal `when` 补一行 `drizzle.__drizzle_migrations`。
- **破坏性迁移（`DROP TABLE` / `DROP COLUMN` / `TRUNCATE` 等不可逆删数据）合入前必须过留存与时间闸门。** 运行时停读写、旧容器排空只证明「不报错」，不证明历史数据都能找回（回滚 SQL 只能重建空表/空列，小时级 `pg-backup` 只保留最新一份 dump；2026-11-25 `#2033` 提前于 `#1937` 的 11-27 留存期删掉 `server_logs` 即因此发生）。开 PR 或合并前必须先核对关联 Issue / ADR 里的保留期与「最早可发布时间」（同步见[发布手册](docs/agents/release.md)），并通过 Admin 页面或请 Nain 核验生产目标表/列是否仍有需保留的历史数据与可验证恢复副本（生产库不能自己查，见[生产只读排查](docs/agents/prod-readonly.md)）；未到日期或未在 PR「怎么回滚」写明核验结论前不得合并或发布（哪怕 CI 全绿）。
- **测试环境**：推 `test` 分支由 `.github/workflows/deploy-test.yml` 先发布独立测试后端（`image-playground-test`，独立数据库与 R2 桶），再发布 https://test.muvloom.online；前端固定连 `https://test-api.muvloom.online`，不读写生产数据。前后端使用同一主仓提交。推 test 一律用 `scripts/test-sync.sh [工作分支...]`（不带分支时只同步 main）：它先确认每个分支推上去的提交在 `Web checks` 里通过了 Deploy test 门禁要的那些 job（列表见 `scripts/ci-reuse-web-checks.sh` 的 `REQUIRED`，不等于 PR 合并门槛；没跑过就派发一次并等待），再从最新 `test` 合入最新 `main` 和这些分支推送，main 中途前进或推送被拒自动重来；不要手工 `git push origin HEAD:test`。别在 `test` 上直接改代码。细节见[测试环境手册](docs/deploy/test-environment.md)。
- 前端发布只用 `scripts/pages-release.sh muvloom|test|admin`（企业域名与 muvloom 同属 muvloom 项目，一个项目、多个域名）；各目标的 Pages 项目与域名写在仓库外的 `pages.env`（默认 `$XDG_CONFIG_HOME/ai-image-playground/pages.env`，可用 `PAGES_ENV_FILE` 覆盖）。现存 `PAID_*` 配置键和 VPS `paid` 目标连接共享生产资源；企业域名使用 `ENTERPRISE_PUBLIC_ORIGIN` / `ENTERPRISE_BFF_BASE_URL`，配置切换与 VPS 受限入口更新见[部署手册](docs/deploy/image-release.md#产品与现存标识)。不要直接调底层 `scripts/pages-deploy.sh`——漏掉分支参数曾把未合并分支发到生产。
- 灵感库（探索页素材流）批量下架、新增、回滚与验收按[灵感库维护手册](docs/deploy/inspiration-maintenance.md)；灵感图存公司账号 R2 桶 `aip-public-assets`，经 `deploy/public-assets-worker` 以 `https://assets.muvloom.online` 对外分发。
- **Agent 发布按[发布手册](docs/agents/release.md)**：合并前检查、`test` 只用 fetch 加快进推送、生产发布、上线核对和回滚。经流水线上线的 PR 合并、数据库迁移、CLI 发布与常规回滚，在 CI 全绿、评审意见处理完毕且确认没问题后**直接 squash merge 推进，不用等 Nain 确认**。合并不等于上线：合并后的改动处于「待发布」，`scripts/release-status.sh` 列出尚未上线的提交；Nain 说发布后会话统一运行 `scripts/release.sh --include <你的提交>`（自动去重：已上线则跳过、已有包含该提交的在跑/排队发布则直接 watch 复用、否则等 `Web checks` 绿后单次触发），发布完成后冒烟。只有绕过流水线、手工改生产服务器或生产数据要 Nain 批准，表格见该手册。查生产问题默认只读，能做和禁止的操作见[生产只读排查](docs/agents/prod-readonly.md)。
- 灾备采用[R2 按需冷恢复](docs/deploy/cold-recovery.md)；macmini2 旧备用已停止。固定 API 切换和跨机器单写者保护尚未上线，恢复演练或同库发布排空都不算完整灾备。

## 项目概况

改 Web 界面前必须先读 [apps/web/DESIGN.md](apps/web/DESIGN.md)，改 Admin 界面前必须先读
[后台设计规范](docs/design/admin-design-system.md)。新增或修改按钮、图标操作、tooltip 时，两端都必须遵守
[图标按钮与提示规则](docs/design/icon-buttons.md)（共享规则的唯一来源）。

`ai-image-playground` — AI 生图工作台。fork 自 [CookSleep/gpt_image_playground](https://github.com/CookSleep/gpt_image_playground)，扩展了 Gemini 原生协议、异步队列模式、可选 BFF 后端、内置 channel discovery。

- `apps/web/` — 前端工作台。画布、已缓存产物与配置存浏览器 IndexedDB；完整 Agent 对话存对应 BFF 的 PostgreSQL；本地按账号与 API 地址隔离对话显示快照，空闲时单并发补齐未打开的历史（前台操作立即让路；后台不淘汰已有快照）；不限制条数，按 `apps/web/conversation-cache.config.json` 的 UTF-8 载荷预算（默认 100 MiB，全站点共享）淘汰最久未访问记录，先展示缓存再同步，不作为完整消息备份。
- `apps/bff/` — **可选**任务队列 BFF（`:37377`），托管 web/dist 同源，跑长任务（绕浏览器 / Edge 长超时）。
- `apps/admin/` — 可选运维面板（`:37378`）。HMAC cookie 鉴权；数据库连接只读，用户与运营写操作一律代理到 BFF。
- `packages/shared/` — 跨 app 协议类型。

两种部署形态（详见仓库根 `README.md`）：

- **Tier 1：纯静态** — 仅 `apps/web/dist`。没有平台渠道，也不能自填密钥，生图不可用
- **Tier 2：静态 + BFF** — Docker 镜像或裸跑 BFF + web/dist 同进程托管。生成只走运营配置的平台渠道

各 app 的内部约定（服务商架构、内置 channel、BFF 定位、queue 协议、官网预渲染等）放在 `apps/web/AGENTS.md`、`apps/bff/AGENTS.md` 与 `apps/website/AGENTS.md`，改到对应目录时自动加载。

## 界面文案与层级规则

改 Web / Admin 界面时都适用，和 [apps/web/DESIGN.md](apps/web/DESIGN.md) 一起执行：

- 去掉不必要的二级标签和描述，让布局本身说明信息。
- 用字号、字重和留白的层级来表达信息主次，不要靠说明文字。
- 默认用户是专业用户，不需要解释型文案，突出视觉重点。
- 沿用产品现有的那套具体视觉风格，不要做成泛泛的"现代简洁"风格。
- 自检方法：把辅助文案遮住，新用户还能完成核心操作，就说明这段文案可以删。

来源：[x.com/luinlee/status/2113085361836744764](https://x.com/luinlee/status/2113085361836744764) 下的讨论。

## 完成任务的硬性检查清单

**任何一次改完代码、提交前都要跑下面三件事**，缺一不可：

1. `pnpm exec biome check --write .` — 自动修 format + import 排序；然后 `pnpm lint` 二次确认 0 errors（biome.json 自身的 schema deprecation warning/info 是已知 noise，可忽略）。`pnpm format` 只改 format、不动 import 顺序，修 lint 错不要用它。
2. `pnpm typecheck` — TypeScript 跨包 build 检查
3. **测试**：按下方云端执行规则，在改动涉及的包目录运行 `pnpm test`，Bun 数据库测试可加 `--filter <路径片段>` 收窄；admin 的 `pnpm test` 先跑全部 vitest，`--filter` 只作用于后面的 Bun 部分。全量测试交云端或 CI。PostgreSQL 集成测试需要执行环境提供 `TEST_DATABASE_URL`，未设置会直接报错失败。

任一项不过就不要合并或发布；为远端检查所需的工作分支推送例外，不代表验收通过。

**资源受限机器的测试守卫**（[`scripts/test-guard.ts`](scripts/test-guard.ts)）：存在 `~/.config/test-guard/constrained`
（尊重 `XDG_CONFIG_HOME`）且不在 CI 时，Vitest 配置与 Bun 隔离运行器拒绝未指定文件的全量运行，指定文件的运行强制单 worker、
文件串行，并通过 `~/.cache/test-guard/run-owner` 保证整机同一时间只有一组测试（后来者排队）。全量测试交远端：
`python3 scripts/cloud-test.py submit`（CI）或 `rmake -c "pnpm test"`（macmini2）；不要设置 `CI` 绕过守卫。

CI（`.github/workflows/web.yml`，PR 以及 push 到 main 和 test 都跑）把 `pnpm lint`、`pnpm typecheck`（含 Admin 构建）、`apps/web` 构建 + 浏览器冒烟拆成并行 job；
完整 `pnpm test` 也并行分片：web 的 vitest 分 3 片，bff 的 Bun 数据库测试（含计费套件）按文件分 3 片（`--shard=i/n`），其余包一个 job，都带 PostgreSQL（Bun 数据库测试 4 路并发）。
`pnpm install` 自动启用 `.githooks/pre-push`（已有自定义 `core.hooksPath` 时不覆盖）：推送前只对改动文件跑 biome、边界与迁移检查，以及受影响包的 typecheck；有 test-guard constrained 标记的机器默认只跑 lint（`AIP_PRE_PUSH=full` 强制 typecheck，`skip` 跳过）。

`main` 由 ruleset 保护：只能经 PR squash 合并，上述 Web checks job 为必需检查。`scripts/check-migrations.mjs`（在 `pnpm lint` 里）要求 `packages/db/drizzle` 相对 main 只追加，且新迁移的 `when` 晚于 main 上时间戳最大的一条（`migrate.ts` 中审计过的 supersession `original` 除外）。

**默认把改动做成可以上生产的 PR 并直接合入。** 代码修改通过检查后，继续创建 PR、等 CI 全绿，并处理评审；确认没问题后直接 squash merge 到 `main`，不用等 Nain 确认。合并后改动处于待发布，Nain 说发布后由会话触发 Deploy production workflow，跟进结果并核验线上版本和行为。用户明确要求仅本地修改或暂不合并时照办。

**交付不能停在本地。** 用户指定测试环境或明确暂不上生产时，完成改动后自动走测试环境发布：工作分支提交并推送 → `scripts/test-sync.sh <工作分支>`（含远端检查与合入 `test`）→ 跟进 Deploy test → 核对线上版本并实测变更。不再次询问是否部署，不把已提交、已推送或 workflow 已触发当作交付完成；失败继续处理，外部阻塞明确报告且待办保持阻塞状态。测试验收不代表获准上生产。

**重任务在远端执行。** 非 Cursor 宿主把测试、typecheck、构建、全仓 lint / format 交给远端（项目 Codex Cloud、`cloud-test.py submit` 派发的 CI，或 macmini2 的 `rmake`）；Cursor 使用自身环境，已在 Cloud 内的任务直接执行，避免递归派发。本机只编辑与轻量调度，云端不可用不擅自回退本机。为远端检查允许先提交并推送工作分支；云端核对提交 SHA，格式化产生改动须取回后重新检查最终版本。发布 workflow 自带的 CI 门禁照常在 GitHub Actions 执行，不在本机重复运行。

公开树云端测试与依赖恢复使用仓库内 `python3 scripts/cloud-test.py`，本机用 `submit` 派发至 CI；命令、SHA 核对、缓存与数据库生命周期见[云端测试入口](docs/agents/cloud-tests.md)。不要依赖仅存在于某次会话的 `/workspace/cloud-prep/test.sh`。

## 合并门槛

合并前必须 CI 全绿，并处理 `/review` 与 `@codex review` 的有效意见；Codex 30 分钟没回复就继续，在 PR 里注明超时。用 squash merge，合并说明用中文。PR 按 [PR 模板](.github/pull_request_template.md) 填写。

`PR rules` 检查（Danger，规则在 `scripts/pr-rules.mjs`）按改动路径核对描述：界面截图、关键流程证据、成本说明、PR 过大、迁移回滚与破坏性迁移留存确认；规则不满足时检查失败，改描述会重跑。它目前不是必需检查，红了要么补齐，要么在 PR 里说明理由交 Nain 决定。

**先验证再开 PR。** 开 PR（包括草稿）之前：

1. 跑完上面「硬性检查清单」的 lint、typecheck 和改动包的测试，再跑改动涉及的构建（前端 `pnpm --dir apps/web build`，Admin `pnpm --dir apps/admin build`，或根目录 `pnpm build`），把命令和结果摘要贴进 PR 的「怎么测的」。
2. 改了界面的 PR，附测试环境（https://test.muvloom.online）的截图并写明环境；只有本地截图不算（`PR rules` 检查，正文里写文件名不算附图）。Admin 没有测试环境，附截图并写明来自哪个环境即可。界面改动对照 [apps/web/DESIGN.md](apps/web/DESIGN.md) 自查：`scripts/check-design.ts` 已包含在 `pnpm lint` 里（CI 也跑），它只查得出能写成规则的部分（原生控件、手写 svg 等），布局、层级和文案是否符合 DESIGN.md 要人对照看。
3. 开一个不带本次对话上下文的子 Agent，只给它 diff 和 [REVIEW.md](REVIEW.md)，让它按里面的格式复查；处理完它的严重问题再开 PR。没做这一步的，在「怎么测的」里写明「未做子 Agent 复查」，并且必须等到 @codex review 的结果再合并，不适用下面的 30 分钟超时；Codex 一直没回就交给 Nain 决定。

**评审。** 怎么评、什么算严重、哪些文件可跳过、输出格式，见 [REVIEW.md](REVIEW.md)。作者 Agent 与 Codex 最多来回 3 轮：第 2 轮起只看新增改动、不重复已提过的问题；3 轮后仍有严重问题就停下，重新想方案或交给 Nain。规则细节见 REVIEW.md「评审轮次上限」。每轮怎么处理的写进 PR 的「评审处理记录」。

**检查齐了直接合并；上线后冒烟。** CI 全绿、评审有效意见处理完毕且确认没问题后，由 Agent 直接 squash merge 到 `main`，不用等 Nain 确认。合并后在汇报里列出待发布的改动；Nain 说发布后触发 Deploy production，等它完成，核对线上版本，再实测改到的功能：接口用只读请求，界面在浏览器里看，关键流程用测试账号；结果写进 PR 评论。冒烟不过就开修复或回滚 PR 直接处理（回滚 PR 合并后同样触发一次发布），并在汇报里说明。

**关键流程证据。** 改到注册/登录、支付/计费、生成（出图、出视频）流程的 PR，必须附测试账号在测试环境（https://test.muvloom.online）走通该流程的截图或录屏，写明账号类型、环境（test.muvloom.online）和提交 SHA；`PR rules` 按 `scripts/pr-rules.mjs` 的 `CRITICAL_FLOWS` 路径核对，只改类型或重构、流程行为不变的，勾「不涉及」并写明理由（至少 10 个字，「不涉及」「无」这类套话不算；降为警告，由评审确认）。路径清单外的流程改动同样要附。证据里不能出现密码、验证码、token 或真实用户数据。`scripts/agent-smoke.ts`（[智能体上线手册](docs/deploy/agent-rollout.md)第七节）、`scripts/pages-browser-smoke.sh`（[部署手册](docs/deploy/image-release.md)「前端启动验收」）和[云端测试](docs/agents/cloud-tests.md)只能作补充：它们不走真实登录、付款或生成，不能代替证据。

**成本与影响说明。** 改到模型调用、模型/供应商切换、定价、额度、计费，或任何会改变推理成本的改动（更贵的默认模型、更多调用次数、更长上下文、更大输出、放宽限额），必须在 PR 描述的「成本与影响」和给 Nain 的汇报里写清楚改了什么、对成本的影响；涉及结算或扣费的还要在标题或正文标明「涉及结算」并在汇报里重点提示。`PR rules` 按 `scripts/cost-impact.mjs` 的路径清单检查：命中时打 `cost-impact` 标签，「成本与影响」只写「不涉及」「无」「N/A」这类套话会失败（写明为什么不涉及即可）；清单外的成本改动同样要写、同样要标出来。未写清成本影响、未标出结算改动的，不要合并。

**安全扫描（已定，2026-10-27）。** CodeQL（`.github/workflows/codeql.yml`）只报告、不拦合并；落在本 PR 改动上的高危告警按 REVIEW.md 当严重问题处理。不用 Dependabot（2026-11-16 起连版本更新也停用，不开 security updates）；第三方 action 仍按 commit SHA 固定，需要升级时手动开 PR。这是决定，不是待办。

## Review guidelines

- Codex 评审本仓库 PR 时，按 [REVIEW.md](REVIEW.md) 的「输出格式」写意见（`[严重|一般] 文件:行号`，旧问题标 `[既有问题]` 放最后）。
- 什么算严重以 REVIEW.md「什么算严重」为准（含 CodeQL 高危告警、只修症状没修根因的 bug 修复）；`[P0]`/`[P1]` 对应严重，`[P2]` 对应一般。
- REVIEW.md「可以跳过的文件」里列的生成物、快照、素材不逐行评（lockfile 只按那里写的做那一项检查）；「不要挑的」里的风格问题不提。

## 测试约定

- **BFF / Admin 后端测试使用 `bun:test`**：数据库与对象存储客户端依赖 Bun runtime，不要换成 Vitest。前端测试继续使用 [Vitest](https://vitest.dev/) 4。不要在同一测试文件混用两套 API。
- **测试文件统一放在 `<app>/src/__tests__/` 下**，保留与被测代码相同的子目录结构。例：
  - 源 `apps/web/src/lib/api.ts` → 测 `apps/web/src/__tests__/lib/api.test.ts`
  - 源 `apps/bff/src/routes/submit.ts` → 测 `apps/bff/src/__tests__/routes/submit.test.ts`
- 测试文件命名 `*.test.ts(x)`；Vitest 默认配置自动发现，不需要单独注册
- **数据库测试一个文件一个进程**：`apps/bff`、`apps/admin` 与 `packages/db` 的 `pnpm test`
  都走 [`scripts/run-bun-tests-isolated.ts`](./scripts/run-bun-tests-isolated.ts)，逐文件 spawn 一个 bun 进程
  （`--filter` 收窄文件，`BUN_TEST_JOBS` 并发，默认 1；跑完全部文件后汇总失败）。每个 suite 从按迁移指纹
  建好的模板库克隆自己的库。
  这些测试在模块顶层把 `DATABASE_URL`、`OPERATOR_CONFIG_FILE` 之类 env 定死，再 import `app`、
  `db/client`、`operator-config` 这些模块单例；同一个 bun 进程里跑多个文件，后导入的文件只会拿到
  先导入者绑好的库和配置。所以**跑包级别的 `pnpm test`，不要用 `bun test <过滤词>`**——后者一次
  加载多个文件。真这么跑时，`resetTestDatabase` 会在第二个 suite 上立刻抛错并指回 `pnpm test`，
  不再伪装成一串 `PostgresError: Connection closed`。
- 外部网络 / 上游 API 必须 mock，测试不能依赖在线服务或宿主机固定文件。PostgreSQL 集成测试可通过 `TEST_DATABASE_URL` 创建并清理独立测试库；文件存在性接缝测试可使用测试进程创建并清理的临时目录。
- `vi.mock` 的字符串路径用相对路径从测试文件位置出发；测试位于 `__tests__/` 下时，到 source 的相对路径要回上若干层，例如 `apps/web/src/__tests__/lib/api.test.ts` 里 mock 源代码：
  ```ts
  vi.mock('../../lib/channels/publicChannels', () => ({ ... }))
  ```

## Runtime 配置

[`packages/shared/src/runtime-config.ts`](./packages/shared/src/runtime-config.ts) 定义 schema。
`runtime-config.json` 只保存连接 BFF 前必须知道的启用状态与地址：`bff.enabled`、默认
`bff.baseUrl`，以及可选的 `bff.baseUrlsByOrigin`。多个前端域名共享发布包时，按当前前端
origin 精确选择映射中的 API；未匹配时沿用默认地址，以保留各域名原有的第一方登录 Cookie。schema
无效或文件不存在时回退到 `BAKED_DEFAULTS`（`bff.enabled=false`）。能力只能由 BFF 求值，前端并行读取
`/api/capabilities` 与 channel 列表，清单不可用时全部按关闭处理，禁止把能力写回 runtime
配置。Docker entrypoint 从 env 生成 runtime 配置；裸跑或纯静态部署可自行生成。

## 单仓版本模型（原私有 overlay 已并入主仓）

- 服务端与前端统一维护在单一公开仓库，`main` 是唯一长期分支；商业能力（计费、订阅、订单、邀请、飞书 OAuth 等）由运行时 `operator-config` 控制（`billing:credits` 默认关闭）。
- 计费表结构与迁移位于 `packages/db/src/schemas/billing.ts` 与 `packages/db/drizzle-billing/`（沿用既有的 `private_billing.migrations` 历史表）；运营收款码与客服二维码保留在私有对象存储，不入仓。
- 旧双仓 overlay 退役说明见 [私有 overlay 与版本模型（已退役）](docs/agents/private-overlay.md)，架构边界与重构蓝图见 [ADR 0034](docs/adr/0034-modular-monolith-and-single-repo.md)。

## 提交规范

- 不要 `git add -A`，工作区常有未追踪的本地配置（`.env.local`、`out.png` 等），容易夹带。**只 add 明确改动的文件**。
- Commit message 用 Conventional Commits（`feat:` / `fix(scope):` / `docs:` …）。
- 在 monorepo 内通常用 scope 指 app，如 `feat(web): ...` / `feat(bff): ...` / `feat(admin): ...`。
- **一个模块/一件事做完就立刻 commit，不要把多件事堆在工作区或暂存区。** 一次会话里改了四处不相干的东西，就是四个 commit；堆成一坨之后既没法单独 review，也没法单独 revert，冲突时更难挑拣。
- 提交的时机是「这件事自己能跑通且验证过」，不是「全部功能都做完」。后续还要改的部分另起 commit。

## Spec / Plan 流程（ask-matt）

复杂改动走 Matt Pocock skills 主流程。**不用 openspec**，也不要新建 `openspec/` 目录：那套流程已退役。

1. `/grill-with-docs` — 面谈把想法磨清；决策落 `CONTEXT.md` 与 `docs/adr/`。
2. 有必须跑起来才能回答的问题（状态模型、业务逻辑、要看见的 UI）→ `/prototype`，用 `/handoff` 进出。
3. 跨 session 的活：`/to-spec` 把对话写成 spec 发到 GitHub Issue（标 `ready-for-agent`）→ `/to-tickets`
   拆成带 blocking 边的 tracer-bullet tickets → 每张 ticket 单独 `/implement`（内部走 `/tdd` 与 `/code-review`），
   ticket 之间 `/clear`。步骤 1–3 保持在同一个 context 里，`/to-tickets` 之前不 compact。
4. 单 session 能做完的：直接 `/implement`。

不确定该用哪个 skill 就 `/ask-matt`。简单 bug fix 直接动手；难查的 bug 走 `/diagnosing-bugs`；
大到一个 session 装不下、方向还在雾里的走 `/wayfinder`。`docs/ROADMAP.md` 里的每一项动工都从第 1 步开始。
这些 slash command 来自开发者本机的 ask-matt 技能包，仓库里没有对应文件；环境里没有这些命令时，不要假装跑过，按本文件其余条款继续，或把缺口写进交付说明。

## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues of `Muluk-m/ai-image-playground` (`gh` CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage` / `needs-info` / `ready-for-agent` / `ready-for-human` / `wontfix`). See `docs/agents/triage-labels.md`.

### Roadmap

Product directions, dependencies and open decisions live in `docs/ROADMAP.md`; tracking issues carry the `roadmap` label.

### Domain docs

Single-context: root `CONTEXT.md` + `docs/adr/`. See `docs/agents/domain.md`.

### 状态机

生命周期用 [`packages/shared/src/state-machine.ts`](./packages/shared/src/state-machine.ts) 的 `defineMachine`，一张转移表是状态、事件和下一状态的唯一来源。已落地的表、示意图和还没接到写入点的清单见 [docs/state-machines/](docs/state-machines/README.md)。新生命周期先补表和测试再改写入；`task-transitions.ts` 里和积分结算写在一起的边不要顺便改。

### 仓库里有什么、没有什么

编码约定就是根 `AGENTS.md`、各 app 的 `AGENTS.md`、`REVIEW.md`、`.githooks/` 和 `.github/workflows/ai-review.yml`（`/review`）以及 Codex 按 `REVIEW.md` 做的 `@codex review`。没有提交 `.cursor/`、`.claude/`、`.agents/` 或 MCP 配置。根目录和各 app 的 `CLAUDE.md` 只有 `@AGENTS.md`，避免两套约定分叉。
