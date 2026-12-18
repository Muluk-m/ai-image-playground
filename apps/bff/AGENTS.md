# apps/bff

BFF 内部判断性约定（其余规则见根 [AGENTS.md](../../AGENTS.md) 与 `pnpm lint`）。

## 边界与职责

- **Secret 守门人**：上游 API key 只在 BFF 进程 env 里，浏览器永远拿不到，客户端请求不带 `Authorization`。`channels.json` 的 `auth.secretRef` / `baseUrlRef` 只写环境变量名（UPPER_SNAKE_CASE），不要写真值；`GET /api/channels` 与 UI 不暴露 `baseUrl` / key。
- BFF 是唯一写入者；启用计费时须遵守提交与预扣同事务、worker 结算或退回（计费路径改动须 Nain 审批，见根 AGENTS.md「计费、支付与密钥」）。
- **不做通用协议翻译**：`upstream.ts` 只允许已验证的 channel 兼容性适配（端点/请求体选择、多图 `n` fan-out 合并），不要扩成任意 OpenAI/Gemini 字段转换代理。

## 内置 Channel 与上游约定

- **`channels.json` 数组顺序是产品契约**：`channels[0]` 是新访客默认模型，新增 channel 往后排。
- 直连上游的独立 channel 须在 `src/lib/upstream/routes.ts` 的 `CHANNEL_ROUTE_STYLES` 登记路由风格（`channels.json` 中 `baseUrl` 含版本段如 `.../v1`；通用网关 `UPSTREAM_BASE_URL` 不含版本段）。
- **异步开关跟着其描述的 `baseUrl` 走**：直连 channel 写在 `channels.json` 的 `defaults.asyncTasks`，通用网关用 env `UPSTREAM_ASYNC_IMAGE_TASKS`。
- **上游无幂等键**：已落库的 `imgtask_…` 一律只轮询不重提；关上游异步前先关我方声明位（否则 404，不静默回落同步）。`UPSTREAM_IMAGE_RESPONSES_MODEL` 优先于异步开关，断流/超时按结果未知处理，不自动重提。
- `maxConcurrency` 为进程内计数（单 worker 副本）；扩多副本前须先改为跨进程租约。

## 内置智能体技能（`apps/bff/skills/`）

格式、图标白名单、`meta.json` 隔离与验证一致性已由 `src/__tests__/lib/agent/shipped-skills.test.ts` 与 `apps/web/src/__tests__/features/agent/lib/agentSkillIcons.test.ts` 强制检查。只需注意测试查不到的两点：

- 正文只能引用真实存在的工具名与参数，不得承诺本轮未提供的能力。
- `.dockerignore` 是 allowlist：`!apps/bff/skills` 那行不在，镜像里就一条技能都没有且不报错；路径一律用 `import.meta.dir` 解析。
- `description` 必须写「何时用 / 不处理什么」（进系统提示词决定触发）；`meta.json` 的 `summary` 写给用户看「能做成什么」。
- 技能条数增加会推高每轮预扣，若顶穿 `agent-billing.test.ts` 的 `unitMultiplier` 区间，如实调整并注明原因。`meta.json` 的 `verified` 只由回填工具写入（见 [skill-verification/README.md](./skill-verification/README.md)）。
