# 0037：高频核心链路耗时治理与 PostHog 埋点持续演进

日期：2026-12-26。状态：实施中（Wave 1 已上线，Wave 2 BFF 零拷贝参考图实施中）。关联：[ADR 0033](0033-observability-on-opentelemetry.md)、[ADR 0034](0034-modular-monolith-and-single-repo.md)、[ADR 0036](0036-codebase-de-entropification-and-agent-parallelism.md)。

## 背景

在 [ADR 0034](0034-modular-monolith-and-single-repo.md) 与 [ADR 0036](0036-codebase-de-entropification-and-agent-parallelism.md) 完成单仓化、热路径分表和全仓 0 运行时循环依赖之后，`v0.4.534`–`v0.4.540`（`#2138`–`#2147`）进一步打通了 PostHog 业务事件、SSE 任务完成通知、启动并行查登录态、按需懒加载弹窗与云端原图 Blob 复用，线上前端异常已降至 0。

基于 PostHog（项目 `Muvloom` / `797563`）在 `v0.4.540` 上线后的真实生产数据（2026-12-25 至 2026-12-26），全链路耗时拆解暴露出仍显著拖慢用户体感与制约迭代的 4 个核心瓶颈：

| 链路环节 | `v0.4.540` 线上实测（PostHog） | 核心根因 |
| --- | --- | --- |
| **1. 参考图提交受理（`submit_ms`）** | `generation_accepted`（`imgs=1`，n=34）：**p50 = 8,072ms、p75 = 9,026ms、max = 10,951ms**（占 42.6s 端到端出图总耗时的 **21.2%**） | 74% 的生成带参考图；目前点击发送后才启动 `reserve → PUT R2 → confirm` 三跳上传，且不缓存会话内已上传的 `media_id`，微调提示词重复生成每次都要重新上传；BFF 受理 `aip-media:<id>` 时还需回源读字节再归档写入一次 |
| **2. 提示词输入与发送交互（INP）** | `/image` 整体 p75 = **372ms**（90 samples）；`div.creation-prompt` 键盘输入 p75 = **764ms / max 1,152ms**；`button.creation-send` = **632ms** | `setPrompt` 每敲一个字都触发 Zustand `persist` 同步执行 `normalizeSettings` + `recentCreationTargets` + `JSON.stringify` + `localStorage.setItem`；`InputBar` 中两处重复 `useEffect` 在离散键盘事件帧内同步调用 `adjustTextareaHeight`（3 次强制回流） |
| **3. 生成完成后首图可见（`fetch_ms`）** | `generation_completed` → `generation_result_visible` 仍耗时 **~5.3s**（其中 `fetch_ms` p75 = **3,488ms**） | `queueClient.fetchImageDataUrl` 仍经 BFF 代理读取结果图字节，并在主线程执行 `bytesToDataUrl` Base64 编码后写入 IndexedDB |
| **4. 重型前端单体与埋点一致性** | `/image` LCP p75 = **5,578ms**；`/p/*` 画布 INP 最高 **896ms**；每次下载同时触发 `output_downloaded` 与 `work_downloaded`；生产 PostHog Source Map 未生效（`resolved: false`） | `NodeCanvas.tsx`（3,188 行）、`InputBar.tsx`（2,402 行）、`AgentComposer.tsx`（1,703 行）仍为大单体热点；CI 发布尚未绑定 `POSTHOG_CLI_API_KEY` / `POSTHOG_CLI_PROJECT_ID` |

## 决定

按「以 PostHog 实测分位数驱动、小步可回滚、零行为破坏」原则分波推进：

1. **Wave 1 — 参考图直传预热与会话复用缓存 + 输入框主线程解耦 + 提交耗时分段埋点（本 PR）**：
   - 新增 `apps/web/src/lib/directSubmitMediaCache.ts`：按账号命名空间缓存已预签名直传的 `mediaId`（带租约提前 5 分钟安全边界、24 条 LRU 上限、切账号自动清空并中止在途请求），支持同图并发复用与超时中止回退。
   - 在用户向输入框附参考图（`attachInputImages` / `attachBatchSharedImages`）时启动后台静默预传（`warmDirectSubmitMedia`），将 3 跳上传 RTT 从点击发送挪到打字等待期；同一张参考图微调提示词重复生成直接 0ms 命中缓存。
   - 在 `packages/shared/src/analytics.ts` 的 `generation_accepted` / `generation_unacknowledged` 补充只读标量字段 `upload_ms`、`upload_cache_hits`、`upload_promoted`，上线后可直接量化预热前后 `submit_ms` 收益。
   - 消除 `InputBar` 打字卡顿：`store/persistence.ts` 按引用缓存 `normalizeSettings` 与 `recentCreationTargets`；`lib/authScope.ts` 新增 `deferredScopedLocalStorage`（浏览器态 200ms 合并写盘，读/删/切账号/切后台/离开页面同步冲刷，测试态保持同步）；`InputBar.tsx` 合并重复高度监听并将 `adjustTextareaHeight` 合并到单帧 `requestAnimationFrame`，移出离散键盘输入帧。
2. **Wave 2 — BFF 侧参考图零二次搬运与结果图去 Base64 直出**：
   - **Wave 2a（本 PR）**：当 `submit` / CLI 收到已就绪的 `durable` 云媒体 `aip-media:<id>` 且满足零拷贝条件（非遮罩、非画布 `candidate`、上游原生格式、`exact_input_indices` 命中或体积 `<= 256 KiB`、真实 `sha256`、`accounts:sync` 开启、附件租约余量 `> 5min`）时，`resolveSubmissionMediaInputs` 直接透传 `StoredImageRef`（携带 `media_id`）与 `sha256`；提交事务内严格按 `users FOR KEY SHARE -> media_objects FOR SHARE` 锁序复核就绪状态与附件租约（并同步在 `purgeExpiredAttachmentMedia` 补齐 `FOR UPDATE` 行锁堵住 EPQ 竞态）；`archiveTaskInputs` 跳过 R2 下载、`pending-inputs/` 标记与 `${taskId}/in/${index}` 二次写入；`commandHash` 统一按输入图字节 `sha256` 归一化（单次预计算并保留滚动发布期旧 data URL 幂等回执回退），保证零拷贝提交与内联 data URL 回退重放幂等等价；`archiveGenerationOutputs` 直接按 `media_id` 复用账本记录。对于以临时附件（`attachment_managed=true`）零拷贝提交但最终 `failed`/`cancelled` 的普通任务，附件仍按租约自然过期不再保留 30 天副本，`/v1/queue/requests/:id/input-image/:index` 遇 `NoSuchKey` 返回 `404 image_not_found`。
   - **Wave 2b（后续）**：将 `queueClient.fetchImageDataUrl` 与本地 `imageCache` 逐步从 Base64 `data:` URL 迁至 `Blob` / `ObjectURL`（对齐 `#2147` 的 `cloudMedia` 模式），并缩短 `generation_completed` 到首图渲染的 5.3s 延迟。
3. **Wave 3 — `NodeCanvas` / `InputBar` / `AgentComposer` 模块拆解与观测收尾**：
   - 按交互层 / 渲染层 / 云同步层拆解 `NodeCanvas.tsx`（3,188 行）与 `cloudNodeProjects.ts`（1,580 行），收紧 `/p/*` 画布 INP。
   - 统一清理重复下载事件口径（收敛 `output_downloaded` / `work_downloaded` 语义）并补齐 CI `POSTHOG_CLI_API_KEY` / `POSTHOG_CLI_PROJECT_ID` 密钥配置以激活生产 Source Map 符号化。

## 验收口径（PostHog 实测对比）

- **Wave 1 目标**：带参考图的 `generation_accepted.submit_ms` p50 从 `8.1s` 降至 `< 2.0s`（二次生成命中缓存 `< 0.5s`）；`/image` 提示词输入 INP p75 从 `764ms` 降至 `< 200ms`。
- **Wave 2 目标**：`generation_completed` → `generation_result_visible` 交付延迟从 `5.3s` 降至 `< 2.0s`。
- **Wave 3 目标**：`/image` LCP p75 降至 `< 2.5s`，`/p/*` 画布 INP p75 降至 `< 200ms`，生产 Error Tracking 堆栈 100% 符号化。
