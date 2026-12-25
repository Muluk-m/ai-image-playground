# apps/bff

BFF 内部约定。仓库级约定见根 `AGENTS.md`。

## BFF 定位

BFF 的公开核心只做四件事：

1. **任务队列代理** — 绕浏览器 / Edge / CF Pages 这类平台的 100s idle timeout（Gemini 3 Pro Image 单张能跑 30-300s）。前端发 `submit / status / fetch` 三段 < 1s 快请求，BFF 内部跑长 fetch 调上游。
2. **Secret 守门人** — 上游 API key 只在 BFF 进程 env 里，浏览器永远拿不到；这是「内置 channel」能让没 key 的用户也能用的前提。
3. **持久化 + 幂等** — PostgreSQL 存 task，浏览器刷新 / 关 tab 后用 `client_request_id` 幂等恢复，不重复扣额度。
4. **托管前端静态产物** — `apps/web/dist` 由 BFF serve（`STATIC_DIR` env），跟 BFF 同源省 CORS preflight。

计费等商业能力已按 [ADR 0034](../../docs/adr/0034-modular-monolith-and-single-repo.md) 并入主仓并通过 `operator-config` 能力开关按需启用（默认关闭）；启用时仍必须遵守 BFF
是唯一写入者、提交与预扣同事务、worker 结算或退回的纪律。

**BFF 不做**：通用协议翻译。`upstream.ts` 只允许已验证的 channel 兼容性适配（端点 / body 形状选择，以及上游不支持多图数量时的 `n` fan-out + 结果合并）；不要把它扩成任意 OpenAI / Gemini 字段转换代理。浏览器不直连上游，生成一律走这里的平台渠道；用户不配置密钥或自定义端点。

## 内置 channel 机制

代码：[`channels.json`](./channels.json) + [`src/lib/channels.ts`](./src/lib/channels.ts) + [`src/routes/channels.ts`](./src/routes/channels.ts)。

- channel id 强制 kebab-case，`auth.secretRef` 指向环境变量名（**UPPER_SNAKE_CASE，不是真值** — 校验器会拒绝长得像 `sk-...` / `AIza...` 的字符串）
- `baseUrlRef` 与 `baseUrl` 二选一，同样指向环境变量名（如 `GROK_BASE_URL`），用于上游地址本身不能进公开仓库的 channel。值必须是**能解析出主机名的 https URL**（channel key 随请求发出，明文 http 会泄露它；只有 `localhost` / `127.0.0.1` / `::1` 允许 http，给本机 dev 反代留口）；env 缺失或不合法时该 channel 整条丢弃并 warn，不回落任何字面地址
- 真实 API key 只在 BFF 进程的 env 里；客户端永远不带 `Authorization`
- BFF 启动时 `initChannels()` 解析 channels.json + 解析 `process.env[secretRef]`；缺 secret 只 warn 不 fatal。
  声明了 `requiresSecret: true` 的 channel 例外：缺 key 时整条丢弃、不进发现清单（直连上游没 key
  就只是个必然失败的模型，如 `veo-video`）
- `maxConcurrency`（可选，1–64 的整数，只允许 gemini-queue）：本进程内同时发往该 channel 的上游请求上限，一单多张拆出来的每条都算；超出的排队，任务超时照常计。`models[].maxConcurrency` 同样取值，写了就按「渠道/模型」单独排队、压过渠道级。Vertex 直连实测（2026-10-22）限流按模型各算各的、每个模型连着只放过 2–3 条，所以 `vertex-images` 的各模型各配 2；接入多密钥池后，仅对明确可区分的独立 GCP 项目（密钥显式配置不同 `projectId` 或与 `VERTEX_BASE_URL` 默认项目不同；项目身份未知的密钥保守共用默认桶）分别隔离并发槽位，选钥优先挑在途数最少的空闲桶，调度器 `taskConcurrencyScope` 同步按活跃独立桶数放大模型上限；持续超速时上游仍会 429，Vertex 请求有备钥先秒切、无备钥再在请求内按 30/60/120 秒退避重发（`upstream/vertex.ts`），用完再交给回落模型或任务级失败。计数在进程内：generateContent 只由 worker 发（BFF 的任务核查只轮询、不发新请求），compose 只有一个 worker 副本，所以等同全局；发版交接时新旧 worker 短暂重叠，多出的 429 走现有重试。扩成多个 worker 副本前要先换成跨进程租约。
- `models[].imageSizes`（可选，非空、不重复，取值 `512` / `1K` / `2K` / `4K`）：该模型真实支持的 Gemini 分辨率档。前端只展示这些档；BFF 发 Vertex 前把不支持的档降到最近的支持档（`nearestImageSize`），不报错。
- `GET /api/channels` 暴露 sanitized channel 列表（不含 `baseUrl` / `auth` / `allowedPaths` / `maxConcurrency` / `models[].maxConcurrency`）给前端 boot 时拉
- UI 必须保持完全隐藏 baseUrl / apiKey；模型可下拉切换
- **channels.json 数组顺序是产品契约**：`channels[0]` 是新访客的默认模型（前端按序注入 profile 并兜底选第一个）。新增 channel 往后排
- worker 调上游默认走 `UPSTREAM_BASE_URL` 通用网关（env 约定 baseUrl **不含**版本段）；独立直连上游的 channel 要在 `src/lib/upstream.ts` 的 `CHANNEL_ROUTE_STYLES` 里按 channel id 登记路由风格，baseUrl/key 单源 channels.json（约定 baseUrl **含**版本段，如 `.../v1`）
- **上游能力声明跟着它描述的那个 baseUrl 走**，这是异步图片任务开关落两处的原因：
  - 直连 channel → `channels.json` 的 `defaults.asyncTasks`（与 baseUrl 同处，如 `grok-images`）
  - 通用网关 → env `UPSTREAM_ASYNC_IMAGE_TASKS`（与 `UPSTREAM_BASE_URL` 同处，覆盖 `gpt-image-2` 这类未命中 `CHANNEL_ROUTE_STYLES` 的 channel）

  网关部署里 `openai-images` 那条 channel 的 `baseUrl: https://api.openai.com/v1` 只是名义地址，`resolveUpstream` 压根不读它；在那儿写 `asyncTasks: true` 字面含义是「api.openai.com 有 /async 端点」，是假的。网关是不是 sub2api 只有 env 知道。
- 打开异步后 worker 提交拿 `imgtask_…` 落库再轮询，重启按 id 接着轮，不重提交、不重计费。**上游没有幂等键**：已落库的 id 一律只轮不重提，重试只补提交缺口。要关上游的异步开关，先关我们这边的声明位——否则提交一律 404（日志 event `upstream.async_disabled`），没有静默回落同步。
- 网关的 Images 桥接主模型不可用时，可设 `UPSTREAM_IMAGE_RESPONSES_MODEL=gpt-6-astra`：仅通用网关的 `gpt-image-*` 新任务改走 `/v1/responses`，图片工具模型保持被选中的那个；该声明优先于异步图片开关，留空保留原协议。已落库的 `imgtask_…` 仍按原协议恢复。新 Responses 请求不产生可恢复任务 id，断流/超时按结果未知处理，不自动重提；图片片段只有收到成功完成事件后才能交付。

## Queue 模式协议（apps/web ↔ apps/bff）

- 前端按 fal.ai-style 协议跟 BFF 交互：`submit → polling → fetch result`，三个端点都是 < 1s 快请求
- channel kind 在前端层叫 `openai-queue` / `gemini-queue`；到 BFF URL 段 `/v1/queue/{provider}/{model}/submit` 时映射为 `openai-compat` / `gemini`（参见 `queueClient.ts` 的 `toQueueProvider`）
- 协议 types 在 [`packages/shared/src/queue-protocol.ts`](../../packages/shared/src/queue-protocol.ts)
- BFF channel 发现协议 types 在 [`packages/shared/src/channel-discovery.ts`](../../packages/shared/src/channel-discovery.ts)

## 智能体技能（Agent Skills）

代码：[`src/lib/agent/skills.ts`](./src/lib/agent/skills.ts) + [`src/modules/agent/tools/library/load-skill.ts`](./src/modules/agent/tools/library/load-skill.ts)。
设计与否决方案见 [ADR 0007](../../docs/adr/0007-agent-skills-progressive-loading.md)。

- 目录约定 `skills/<image|video|shared>/<skill-name>/SKILL.md`，按
  [agentskills.io](https://agentskills.io) 标准。图片、视频与 `shared/` 目录合为同一份清单，正文按需读取；
  共享目录去重，技能标识应全局唯一。同目录可放 `references/*.md` 这类附属文件。
- frontmatter 只认 `name` 与 `description`。**`name` 必须与父目录同名且是 kebab-case**（框架
  loader 会校验，不符只记 diagnostic 不丢弃）；**`description` 缺席那条技能直接被丢掉**。
- **正文第一行写一个中文一级标题**（`# 分镜短片`），它就是界面上那个名字（`title`）：标准把
  `name` 钉死成 kebab-case，直接显示就是一串英文。没有一级标题时回退到 `name`。标题只进
  `/` 菜单与面板上「读取技能：…」那一行，**不进系统提示词的 `<available_skills>`**——那里只有
  name / description / location。
- **`description` 写成「何时用 / 不处理什么」**，这是 Agent Skills 的惯例，也是常驻上下文里
  唯一进模型眼睛的东西——它决定模型会不会在对的时候调 `loadSkill` 把正文读进来。写成一句功能
  介绍等于关掉这条技能。
- **加技能必须同时写 `meta.json`**，与 `SKILL.md` 同目录：
  `{ "icon": "<lucide 图标名，kebab-case>", "summary": "<写给用户的一句话，≤30 个汉字>" }`。
  - `icon` 是 `/` 菜单、面板技能行左侧那个图标。名字写成 lucide 的 kebab-case（`clapperboard`，
    不是 `Clapperboard`），**并且要同步加进前端白名单**
    [`apps/web/src/features/agent/lib/agentSkillIcons.tsx`](../web/src/features/agent/lib/agentSkillIcons.tsx)
    的那张静态 import 表——漏了前端就只能回退成默认图标，
    `apps/web/src/__tests__/features/agent/lib/agentSkillIcons.test.ts` 会红。
    **技能之间不许撞图标**：图标是用来一眼分辨场景的，重了等于没有。
  - `summary` 是菜单第二行给用户看的那句话，写「它能帮你做成什么」，
    **不要以「何时用」开头**——那是写给模型的 `description` 的写法，露给用户既难读又会被截断。
  - **`meta.json` 只走界面**：它不进系统提示词、不进任何给模型的文本（`<available_skills>`
    仍然只有 name / description / location），`shipped-skills.test.ts` 钉着这一条。
  - 读不到、不是 JSON、字段不合规都**只回退不丢技能**：图标退到 `sparkles`、简介退成空串
    （界面自己回退到去掉「何时用：」的 `description`），并打一条 `agent.skill_meta_*` 的 warn。
    为什么是旁路文件而不是 frontmatter，见 [ADR 0007](../../docs/adr/0007-agent-skills-progressive-loading.md)。
- `meta.json` 还可以写场景引导用的四段（见 [ADR 0020](../../docs/adr/0020-skill-asset-slots-starters-verified.md)
  与 CONTEXT.md「素材位 / 起手句 / 场景 / 已验证」）：`inputs`（素材位）、`starters`（起手句，`{key}` 只能引用
  声明过的位）、`scene`（`ecommerce` / `poster` / `scene-character` / `look`）、`verified`（`{date, model, score}`）。
  解析在 [`src/lib/agent/skill-starters.ts`](./src/lib/agent/skill-starters.ts)；目录接口只发算好的布尔
  `verified`，验证记录本身不出 BFF。端点测试在 `src/__tests__/routes/agent-skill-starters.test.ts`。
- **正文只能引用真实存在的工具名与参数**。所有创作轮共用生图、生视频及画布工具，实际可用性仍按
  部署能力、模型及对话/画布入口过滤；不得承诺本轮未提供的能力。
- 启动时加载一次并缓存（`ensureAgentSkills()`），diagnostics 打 warn 不 fatal。测试用
  `setAgentSkillsRootForTesting(dir)` 换根目录并丢缓存。
- **加目录记得同时看 `.dockerignore`**：那是 allowlist，`!apps/bff/skills` 那一行不在就打不进镜像，
  而且构建与启动都不会报错，只会一条技能都没有。路径一律 `import.meta.dir` 解析，镜像里 cwd 是
  `/app`，靠不住。
- 怎么测：加载与 diagnostics 用临时目录（`src/__tests__/lib/agent/skills.test.ts`），
  跨旧 mode 的工具一致性与系统提示词（`src/__tests__/lib/agent/tools/modes.test.ts`），
  端点与 `/skill-name` 显式调用（`src/__tests__/routes/agent-skills.test.ts`）。
  **改 `skills/` 下随仓库发的那几条技能会动到路由测试里的工具清单断言**——`loadSkill` 只在
  有技能时才进清单。
- **随仓库发的技能有一份体检**（`src/__tests__/lib/agent/shipped-skills.test.ts`）：它加载真实的
  `apps/bff/skills`，断言零 diagnostic、每条有中文一级标题、`description` 含「何时用 / 不处理」
  且不超过 120 字、`name` 与目录同名、清单内不重名、正文里反引号包着的工具名都属于注册表的
  工具集合、每条都有合法的 `meta.json`（图标非空且
  两个 mode 合起来互不重复，简介非空、≤30 字、不以「何时用」开头）、系统提示词里不含任何
  `meta.json` 的内容。加技能先看它。
- **技能条数会推高每轮的预扣**：`description` 进每一轮的系统提示词，条数一多
  `agent-billing.test.ts` 里那两条 `unitMultiplier` 区间就会被顶穿。那不是 bug，如实调区间并在
  注释里写清这次为什么上移。
- **`meta.json` 的 `verified` 只能由回填工具写**：技能目录下 `verification/` 放 3 组测试输入与
  打分记录，跑图、打分、回填的流程见 [`skill-verification/README.md`](./skill-verification/README.md)。
  过线判据只有 `src/lib/skill-verification/record.ts` 一处；`shipped-skills.test.ts` 核对
  `verified` 与记录一致、模板的 `verified.model` 等于钉死模型。验证数据不进镜像（`.dockerignore`）；`skills/` 下只多每条技能的 `verification/`，别的目录放到技能树外。
