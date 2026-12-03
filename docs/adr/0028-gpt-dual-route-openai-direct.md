# 0028 GPT 双通道：OpenAI 直连 + sub2api

状态：已实现（分支 `feat/gpt-dual-route`，基于 #1604；整个需求一个 PR 上线）。

## 背景

`gpt-image-2.5-flare`、`gpt-image-2.5-sunburst` 原来只走 sub2api（`UPSTREAM_BASE_URL`）。sub2api 的
Codex 图片路径丢弃 size 与 quality，一律出约 1.57MP 一档、单张约 40 秒；比例只能写进提示词，多张靠
BFF 拆成多个单图任务。OpenAI 组织是 Tier 1（每模型 20 张/分钟），直连每月预算约 200 美元。

## 决策（Nain 2026-10-31 确认）

- **两条通道共用 `openai-compat` provider，发送前按通道适配参数**（`apps/bff/src/lib/upstream.ts`
  `adaptGptRequest`）：
  - sub2api：把构图句写进提示词（`buildAspectInstruction`，已有就不重复）；n 照旧 fan-out。
  - 直连：发原生 size / quality / n；提交时钉上的防改写前缀与构图句用 `unshapeQueuePrompt` 剥掉；
    2.5 的 `auto`/未指定画质：2026-12-03 起会员创作页直出（`web-direct`）与 CLI（`cli-strict`）改发 `high`（高画质在 2026-11-12 `#1836` 起已是会员同价权益，实测 `medium` 在复杂多图海报上会出现乱码与细节退化，导致会员从 sub2api 切直连后画质反降）；非会员及 `agent` / `stage` / `batch` / `look` ceiling 入口仍改发 `medium`（不越过会员门与 ceiling 收口）；显式选了 `low` / `medium` / `high` 原样透传。直连预算预占与兜底估算同步按解析后的画质计算。
  - 防改写前缀仍由创作页开关与智能体在提交时加；构图句在直连开着时由服务端在 sub2api 这一侧补
    （前端看到 `size` 能力后不再写）。
- **直连只上 flare 与 sunburst**（`packages/shared/src/gpt-direct.ts` `GPT_DIRECT_MODELS`）。
- **选路**（`apps/bff/src/lib/upstream/gpt-routing.ts`）：会员默认直连；直连满了（每分钟张数、在途数、
  429 冷却）、超了月预算或不可用，立刻走 sub2api，不排队。非会员默认 sub2api，sub2api 熔断
  （本进程连续 5 次服务端失败，熔断 60 秒）才借直连。2K/4K/高画质的请求只可能来自会员，按会员处理。
- **换路一次**：一条路发出请求后超过单路时限（直连 150 秒、sub2api 240 秒）没结果，或明确不可用
  （429、5xx、连接中断）时换另一条路重试一次，两路共用 15 分钟硬截止，剩余不足 60 秒不换。
  非会员只在 sub2api 超时时借直连，sub2api 报错计入熔断。换不过去时不掐断原请求。sub2api 异步任务
  一旦受理就不换路（交给轮询与对账）。用户取消、部分出图、参数错不换路。直连原生 n 每多一张，单路时限
  多 30 秒；会员选了直连却在直连额度上排了 5 秒还没发出（探到额度后被别的 worker 抢走），也换到 sub2api。
- **会员档位**：非会员只有 1K、非高画质；2K、4K、高画质只开给会员。提交时非会员越档静默收到 1K
  （按原比例缩放、宽高取 16 的倍数），高画质改 medium。智能体、阶段授权、批量执行、自动提交、
  灵感套用一律按基础档（授权与报价按倍率 1 冻结），会员档位只在创作页直接提交时生效。带遮罩的局部编辑
  尺寸跟着原图走，档位一律按 1K 计。
- **定价**（2026-11-12 起，Nain 定）：只按档位的积分倍率（`gptImageRateMultiplier`，以 1K 为 1）：
  1K 1、2K 1.2、4K 1.5，即单价 100 时 100 / 120 / 150 积分。画质不影响价格，高画质只是会员权益；
  带遮罩的局部编辑按 1K 计。此前按 2026-10-31 直连实测输出 token（1K 196/439/1756、
  2K 397/892/3568、4K(3840x2160) 371/865/3336）定的 1K 1/1/4、2K 1/2/8、4K 1/2/8（low/medium/high）
  已废弃：它让会员 1K 高画质按 400 扣，与价目页的每张 100 不符。
  每条路开跑前把通道写进 `tasks.gpt_route`；会员高档请求最后落在 sub2api 时，`finishTask` 按它把结算
  倍率改回 1、差额退回。执行、归档重试与对账三条完成路径都经过这里，不依赖上游 payload 里的标记。
  fan-out 合并结果时各条 usage 相加保留，直连成本按实际 token 记。
- **预算**（`apps/bff/src/lib/upstream/gpt-budget.ts`）：每条直连请求按上游回报的 usage 折算成本写
  `gpt_direct_usage`（拿不到 usage 时按档位估算并标 `estimated`；明确 HTTP 错误不计）。台北时间自然月
  累计 + 本单预估超过「月预算 × 封顶比例（默认 100%）」就不再选直连。用到 80% 发运维告警（`gpt-budget`）。
  失败退款照旧全额退积分，直连已花的成本由平台承担。
- **限流**：沿用 #1604 调度器。直连每模型 16 张/分钟、合计在途 8、429 冷却 60 秒；sub2api 每个环境
  在途 8（默认值从 0 改为 8）。
- **会员判断**：公开树新增可选钩子 `PrivateTaskHooks.isActiveMember`（先扩后缩），私有 overlay 另提 PR
  实现。钉住的 overlay 没有这一项时一律按非会员：只走 sub2api（熔断或超时才借直连），2K/4K/高画质锁住。
  前端会员态问服务端 `GET /api/gpt/premium`（直连开着且是会员），不依赖 overlay 的前端 `membership` 槽
  （muvloom overlay 没挂这个槽，挂上会多出页头徽标）。没有 overlay 的公开树自部署同样锁在基础档；企业域名共用生产 overlay 与后端。
- **密钥**：直连用 channels.json 里 openai-images 的 `OPENAI_API_KEY`，另加开关 `GPT_DIRECT_ENABLED`
  （正式站这把 key 曾是占位值，没有开关就分不出来）与可选 `OPENAI_ORG_ID`。sub2api 仍用 `UPSTREAM_*`，
  Vertex 用自己的。直连没开时服务端不对外声明这两个模型的 `size` 能力、一律收基础档，行为与直连上线前一致。

## 实测（2026-10-31，真 key，共约 0.6 美元）

- 尺寸约束：宽高为 16 的倍数、最长边 ≤3840、长宽比 ≤3:1、像素 655360–8294400。
- 直连单张 9–33 秒（高画质偏慢）；flare 与 sunburst 的 token 用量一致。

## 迁移

`0082_upstream_scheduler`（`when` 1793300000000）：调度器两张表、`gpt_direct_usage`、`tasks.gpt_route`。
2026-10-31 查测试库 `drizzle.__drizzle_migrations` 已应用到 1793200000000（#1599 的 0079、CLI 分支的
0080/0081 都在测试库跑过），生产库到 0078；本迁移原占 0080，没有在任何库执行过，改号排到所有已占用的
编号与时间戳之后。CLI 分支（`0081_cli_device_oauth`，`when` 1793200000000）若在本 PR 之后合进 main，
时间戳早于本迁移会被 drizzle 跳过，须按「后合改号」改到 0083 之后。

## 开关关闭时的既有行为变化

- 经 sub2api 的 GPT Image（含 gpt-image-2 等非直连模型）新增本环境在途 8 的闸门（默认值从 0 改为 8，
  `GPT_SUB2API_CONCURRENCY=0` 可关）；到达率长时间高于上游吞吐时会排队，排满 15 分钟按未执行失败并退款。
- flare / sunburst 走 sub2api 时由 BFF 在发送前补构图句（已有就不重复）。前端在直连关闭时照旧自己钉，
  提示词不变；只有带 size、却没钉构图句的入口会多出这一句。

## 上线步骤

1. 公开 PR 合并：默认关闭（`GPT_DIRECT_ENABLED` 为空）。
2. 私有 overlay 的 `isActiveMember` PR 合并，`overlay-bump` 把 `private.lock` 抬上去（会触发一次发布）。
3. 测试环境打开：配真 `OPENAI_API_KEY`、`GPT_DIRECT_ENABLED=true`，会员与非会员各走一遍，核对会员
   2K 高画质单的实扣积分 = 单价 × 1.2。
4. 正式站换真 key 并打开开关。开关切换后，还开着旧页面的前端会继续钉构图句，阶段授权按两种写法都认。

## 多密钥（2026-11-05）

直连可以按顺序配多把 OpenAI key，每把单独一个月预算。只配 `OPENAI_API_KEY` 时仍是一把，
预算仍是 `GPT_DIRECT_MONTHLY_BUDGET_USD`，行为与本节其余部分一致。

- `OPENAI_API_KEYS`：逗号分隔，顺序就是优先级。配了它，直连不再用单个 `OPENAI_API_KEY`
  （那个变量仍是 channels.json 里 openai-images 的渠道密钥）。
- `OPENAI_API_KEY_BUDGETS_USD`：与密钥一一对应的正整数美元预算，例如 `200,500`。条数必须相同。
  `GPT_DIRECT_BUDGET_PERCENT` 对每一把都生效。
- 日志和后台只显示 HMAC-SHA256 前 8 位加密钥末 4 位（`a1b2c3d4…wxyz`），不记录完整密钥。
  HMAC 密钥是 `INTERNAL_API_TOKEN`（没有则 `EMAIL_CODE_SECRET`，再没有才用
  `UPSTREAM_SECRETS_MASTER_KEY`）。0090 还没上线，没有旧的裸 sha256 指纹。换这把已经在用的密钥会让
  本月已记花费和停用状态对不上。
- 额度耗尽、账单停用、401 或密钥失效：这把写入 `gpt_direct_key_state`，所有 worker 立刻停用，
  本单改用下一把，不算 direct/sub2api 那一次换路，并踢一轮 `gpt-key` 运维告警。后台可以按指纹恢复。
- 429：这把冷却 `SCHEDULER_RATE_LIMIT_COOLDOWN_MS`（默认 60 秒），期间用下一把。还有下一把时不冷却
  整条模型桶，否则下一把也占不到额度。没有下一把时模型桶照旧冷却，下一单会等，而不是立刻再打。
- 本月花费达到这把自己的封顶：换下一把。预算用满不写停用标记，下个台北月花费窗口滑走就恢复。
- 每一把都不可用，才按原来的规则退回 sub2api。
- 每笔 `gpt_direct_usage` 带 `key_fingerprint`。上线前的空指纹行算进当前第一把，避免旧账丢失。
- `OPENAI_ADMIN_KEY` 可选。配了之后后台再拉 OpenAI Costs API 对账；没配就隐藏。这把密钥不参与生图。
  面板上的花费是平台按 usage 估算的，不是 OpenAI 账户余额。
- 后台 `/providers` 的「密钥池与预算」页签可以增删、改预算、排序、停用和恢复；旧 `/gpt-direct` 深链保留并重定向到该页签。密文用 `UPSTREAM_SECRETS_MASTER_KEY` 做 AES-256-GCM，和上游密钥替换同一套，明文不回显。后台有记录就只走这些；没有记录才退回环境变量。
- 直连页签按需读取花费数据，7／30 天范围保留在 URL；各 BFF／worker 每 10 秒刷新，后台保存后当前进程立即刷新，不用重启。未变更的密钥配置只检查内容版本，跳过解密；渠道文件与有效密钥未变化时不重建渠道。周期刷新不叠加排队。全部密钥手动停用或被快照确认额度耗尽／失效时，任务在内存里跳过选钥查询；后台恢复或后续刷新解除该状态。冷却与预算不作为永久停用缓存，仍按实际请求检查。2.6 独立直连也使用启用状态与硬停用快照，不向已停用 key 派发。
- 告警扫描直接读数据库中的后台 key 清单、`enabled` 与自动停用原因，不依赖各 worker 的刷新快照；只有后台无记录才读环境变量。手动停用或移除 key 后解除该 key 的告警，不清除额度耗尽／失效原因；重新启用仍须显式恢复自动停用状态。解除通知只说明告警结束，不声称密钥已重新可用。
- `0097_task_gpt_route_attribution` 新增 `tasks.gpt_key_fingerprint`；所有直连模型（包括 2.6 独立直连）在共用的实际派发边界记录安全指纹，换到 sub2api 时清空。归因写入与响应一起等待，不推迟传输启动；归档重试保留原归因。`queue_tasks` 视图按实际历史列顺序追加缺失的公开字段，保留授权与依赖；Admin 任务列表、用户／设备任务和详情展示通道及指纹，旧任务指纹为空。迁移回滚脚本在 `packages/db/drizzle/rollback/0097_task_gpt_route_attribution.down.sql`；常规代码回滚可保留这两个可空字段。
