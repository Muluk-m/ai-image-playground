# apps/web

前端工作台判断性约定（机械检查见 `pnpm lint` 与根 [AGENTS.md](../../AGENTS.md)）。

## 按需读取

- UI 改动：先读 [DESIGN.md](./DESIGN.md)（及其「目录 / 入口」下的设计系统文档）与 [icon-buttons.md](../../docs/design/icon-buttons.md)。
- 文案、语言与主题：先读 [display-settings.md](./docs/agents/display-settings.md)。
- 公共官网与指南渲染：先读 [apps/website/AGENTS.md](../website/AGENTS.md)。

## 组件复用与样式

- 新增 UI 前先在 `src/components/`、`src/features/`、`src/hooks/` 检索已有封装；优先复用或兼容扩展，仅在确有能力缺口时新增并在 PR 说明理由。
- 作用域 CSS 使用低 specificity 的 `:where(.panel) button` 写法，避免压过组件 utility。
- `ui/` 与 `apps/admin` 的共享原语保持字节一致（由 `parity.test.ts` 检查）；`ui/` 用 `@/` 别名，业务与组合层用相对路径。
- 测试 Radix 组件复用 [helpers/radix.ts](./src/__tests__/helpers/radix.ts)；断言用户可见结果与可访问状态，不用固定 sleep。

## 认证、渠道与指南边界

- **生成提交一律经 `src/lib/generationJob.ts`**，不要在调用方自己拼 `callImageApi`。

- **被动请求禁止调用 `requireAccount()`**（启动拉取、轮询、云端历史不能自己弹登录框）；仅用户显式触发需要账号的操作走 `loginPrompt.ts`。
- `authenticatedBffFetch` 的 401 仅在 `isSignedIn()` 为真时触发 `SessionExpiredCard`；匿名访客的 401 是正常权限边界。
- 计费门禁（`usePrivateSubmissionGuard` / `getPrivateSubmissionGuard`）在 `accountRequired()` 为真时不拦截，让位给登录框。
- `channelStore` 是全量渠道，`publicChannels` 是图片视图（滤掉视频模型）；图片侧一律走后者，用户优先看到模型名。
- 指南页面改名或拆分时将旧地址与锚点写入 `moved` 保留跳转，不直接删除；mp4/webm 不入仓，放外部对象存储。
