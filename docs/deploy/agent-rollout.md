# 在一个部署里打开智能体

`agent:chat` deny by default，13 张实施票合并后它仍然是关的。这份文档是把它打开的可重复步骤，
历史首次执行记录：2026-09-14 在 tx-vps 的 `image-playground-paid`（muvloom 项目）与 `image-playground-internal`（当时的 qlj 项目）上执行。当前只维护 muvloom 生产（`paid`）与隔离测试（`test`）；企业域名共用生产后端，不单独启用能力。

改的全是部署侧的配置，**不改代码、不重新构建镜像**。只要镜像里已经有智能体代码（合并于 PR #345 之前），
照此走一遍即可。

## 零、先确认镜像里有代码

```sh
git ls-tree -r --name-only <部署中的 commit> -- apps/bff/src/lib/agent | head -1
```

有输出就继续；没有就先部署一个新镜像，本文档不涉及构建。

## 一、先验网关透不透传 `stream_options`

**这一步不能跳。** 不透传的话，轮的用量为空，结算按预留额全额收，用户被系统性多扣。

容器里通常没有 `curl`，从宿主机打，密钥只在 shell 变量里流转：

```sh
BASE=$(docker exec <bff 容器> printenv UPSTREAM_BASE_URL)
KEY=$(docker exec <bff 容器> printenv UPSTREAM_OPENAI_API_KEY)
curl -s "$BASE/v1/chat/completions" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"<对话模型>","stream":true,"stream_options":{"include_usage":true},
       "max_tokens":16,"messages":[{"role":"user","content":"say ok"}]}' | tail -3
```

末帧必须是 `"choices":[],"usage":{...}` 那一条。看不到 `usage` 就**不要开计费上线**。

顺带看一眼 `$BASE/v1/models`，确认对话模型与摘要模型都在清单里。
生图、生视频不走这个网关，走 `apps/bff/channels.json` 的渠道，不用在这里找。

## 二、备份两个配置文件

```sh
d=~/.config/ai-image-playground/apps/<project>
ts=$(date -u +%Y%m%dT%H%M%SZ)
cp -a $d/app.env               $d/app.env.bak-agent-$ts
cp -a $d/operator-config.json  $d/operator-config.json.bak-agent-$ts
```

## 三、先写单价行，再开能力

顺序不能反：能力开着而单价缺失，每一轮都会在预扣这步被拒。反过来先写单价是惰性的，不影响现网。

`billing_model_prices` 的主键是**真实模型名**，不是伪模型 `agent-chat`——`start-turn.ts` 传的是
`config.agent.model`。`updated_at` 在库里是 `timestamptz`，用 `now()`，不要塞 epoch 毫秒。

```sql
insert into billing_model_prices
  (model, credits_per_image, unit, output_credits_per_unit, output_reserve_tokens, active, updated_at)
values
  ('<对话模型>', 2, 'kilo_token', 10, 1500, true, now())
on conflict (model) do update set
  credits_per_image       = excluded.credits_per_image,
  unit                    = excluded.unit,
  output_credits_per_unit = excluded.output_credits_per_unit,
  output_reserve_tokens   = excluded.output_reserve_tokens,
  active                  = excluded.active,
  updated_at              = excluded.updated_at;
```

`credits_per_image` 在 `unit='kilo_token'` 这行表示**每千输入 token 的积分数**，列名是历史遗留。
`outputPriceRatio` 由 `output_credits_per_unit / credits_per_image` 推出，
2 / 10 得 5，与 `FALLBACK_CHAT_PRICING` 的 5 一致。档位依据见
[`docs/research/agent-token-pricing.md`](../research/agent-token-pricing.md) 的 C 档。

**为什么是 C 档而不是调研推荐的 B 档。** 调研成文时智能体还是一个独立功能，一轮对话对标
一次出图，B 档的 60 积分（0.6 张图）合理。但创作模式的输入框合一之后（#351），出图要先过
一轮对话，两笔钱叠在一起：B 档下一张图从 100 变成 160，贵六成，用户会觉得对话在收过路费。
C 档一轮 20 积分，同一张图变成 120，多付两成，这个量级才不影响出图这个主业。

调研里 C 档标注为「贴钱」，那是按上游**官方价**算的。本项目走中转网关，图片单价当初也是按
中转价（官方价的 5~10%）定的，同一条基准下 C 档仍有正毛利。真要核准得拿到网关的实际计费口径。

只有 muvloom 部署需要这一步。免费部署没有计费表，跳过。

## 四、写环境变量

追加进 `$d/app.env`。重复执行前先 `sed -i '/^AGENT_[A-Z_]*=/d'` 保证幂等。

```sh
AGENT_CHAT_MODEL=gpt-6-luna
# 以下两个参数只作未登记旧模型的兜底；已登记模型以 models.config.json 为准
AGENT_CHAT_CONTEXT_WINDOW=128000
AGENT_CHAT_MAX_TOKENS=8000
AGENT_SUMMARY_MODEL=gpt-6-luna
# 下一句预测专用，使用 Luna。留空跟随摘要模型，再没有才跟随对话模型。
AGENT_FOLLOWUP_MODEL=gpt-6-luna
# 搜索打的是 /v1/responses，不跟随下一句模型。留空才跟随摘要模型、对话模型。
AGENT_SEARCH_MODEL=gpt-6-luna
# 自定义摘要模型或网关窗口更小时，填该摘要模型的真实窗口
# AGENT_SUMMARY_CONTEXT_WINDOW=16000
AGENT_IMAGE_MODEL=gpt-image-2.5-flare
AGENT_VIDEO_MODEL=grok-imagine-video-1.5-lite
```

`AGENT_CHAT_CONTEXT_WINDOW` 与 `AGENT_CHAT_MAX_TOKENS` 只供未登记在
`apps/bff/src/lib/agent/models.config.json` 的旧模型兜底，不能覆盖已核实的模型额度。
三档模型的压缩、出站硬闸与预扣都读取本轮所选模型的 `contextWindow`。

三档模型分别是低 `gpt-6-luna`、中 `gpt-6.2-sol`、深 `gpt-6-astra`。
工作台速度默认均衡。用户也可以选「自动」，短操作优先快速，带参考图或较长的常规请求优先均衡，分镜规划、多步创作和画布阶段复查优先深度。实际模型和价格由后台各档配置决定。已完成的画布运行在没有新选区或附件时追问「然后呢」，只给建议，不调用工具。

没有新选区或附件时，追问已完成作品的下一步或画面细节会重新读取该阶段的图片预览。每个成功图片节点最多取首张，共最多六张，按实际输入用量计费。预览反映当时的交付，不包含后来手动修改的内容。已删除、读不到或超出预算的图片不能用于判断画面。

显式配置 `gpt-6.3-astra` 时，窗口为 1,050,000，最多输出 128,000。[官方标准价](https://developers.openai.com/api/docs/models/gpt-6.3-astra)按每百万 token 计，输入、缓存输入、输出分别为 8、0.4、40 美元。输入超过 272,000 时整笔按 16、0.8、60 美元计，缓存写入另计。切换深度档前在「模型与计费」核对网关采购价、独立积分价格及推理强度，保留现有档位作为回退。仅登记窗口不会更改已保存的档位。
三档模型按 100 万 token 的预算窗口、128000 token 最大输出处理。
压缩与出站硬闸预留完整的模型输出额度；旧 output reserve 配置兼容读取但不再参与计算。
摘要任务仍使用自己的小输出预算；下一句使用 Luna，保留 400 token 输出预算。
依据与中转验收见[输出额度核验](../research/agent-model-output-limits-2026-10-13.md)。
当前暂不使用 Claude 系列。部署私有 `app.env` 的 `AGENT_FOLLOWUP_MODEL` 也必须改成
`gpt-6-luna`，只更新镜像不会覆盖旧的 Haiku 环境值；由正常发布创建新执行器后生效。
通用密钥路由仍保留，但当前模型选择不使用 `UPSTREAM_CLAUDE_API_KEY`。

生图与生视频模型必须是 `channels.json` 里的模型，且在单价表里 active，否则工具提交会被拒。
留空则取该类目的第一个，当前分别是 `gpt-image-2.5-flare` 与 `grok-imagine-video-1.5-lite`。

`AGENT_SUMMARY_MODEL` 必须是网关**当下**还在供的模型。它配错不会让任何东西报错：摘要失败
只打一条 `warn`，轮照常完成，用户只是拿到被截断而不是被摘要的上下文。线上就这么静默跑了
一段时间——`gpt-5.4` 系列下架后这里还留着 `gpt-5.4-mini`，网关回 400「model is not
supported」，是确定性错误因而不重试，三次就把熔断器打开，压缩从此再没成功过一次。
配之前拿它打一次 `/v1/chat/completions`，别只看 `/v1/models`。
摘要使用自己的模型窗口，扣除提示词、上一版摘要、1500 token 输出和估算缓冲后再分段。
三档对话模型已登记 100 万 token 的预算窗口；其他摘要模型应设置
`AGENT_SUMMARY_CONTEXT_WINDOW`，网关实际窗口较小时也用它覆盖登记值。

## 五、开能力，同时把阈值写死

`operator-config.json` 的 `capabilities` 加 `"agent:chat": true`，`quotas` 补齐八项。
这些阈值控制缓冲和摘要保留量；模型窗口与输出预留都来自模型登记表。
`agent:compaction-output-reserve-tokens` 已废弃，保留兼容读取，不再控制输出预留。

```json
"agent:compaction-output-reserve-tokens": 8000,
"agent:compaction-buffer-tokens": 8000,
"agent:compaction-verbatim-tokens": 6000,
"agent:compaction-keep-tokens": 6000,
"agent:compaction-failure-threshold": 3,
"agent:compaction-cooldown-minutes": 60,
"agent:turns-per-device-minute": 10,
"agent:turns-per-ip-hour": 200
```

### 同轮同模型并行（可选）

`agent:turn-model-parallelism` 控制智能体同一轮里、同一模型最多同时跑几条生成，默认 1（一律串行）。
channels.json 声明了并发上限的模型（如 Vertex 的三个）不受它影响，始终一次一条；账号并发和 worker
并发照旧在后面把关。先在测试环境验收，再在共享 muvloom 生产后端放开，例如 `"agent:turn-model-parallelism": 3`；
放开后看上游 429 与重试有没有变多，出问题改回 1 再 `app-compose.sh up` 即可，不用回滚发版。
旧版本不认识这个键会拒绝启动，**只能在包含它的版本上线之后再写进配置**。
它管不到账号并发。muvloom 版（加载私有计费层）里，账号并发取套餐的 `max_concurrent_tasks`，没有订阅时是 1，
同一时间只跑一张，配多大都看不到并行，只有套餐并发上限大于 1 的会员才会受益；在测试环境验证并行时要用这类账号。
不带私有计费层的公开树自部署按默认账号并发 3，不受订阅影响；这不是当前企业域名的独立部署形态。

### 联网工具没有开关

搜索网页、读取网页、取网图、抓商品图**不由能力开关控制**，开了 `agent:chat` 就都在场
（取网图与抓商品图还要这个人已登录、且部署开着 `accounts:sync`——它们要往用户媒体里写）。
原来那位 `agent:web` 已经退役（`RETIRED_CAPABILITIES`）：旧配置里留着它不会让服务起不来，
但也不再有任何作用，可以删掉。

要配的只有 `AGENT_SEARCH_MODEL`。上面把它写成 `gpt-6-luna`。**它打的是 `/v1/responses` 上托管的 `web_search`，与对话模型
不是同一个端点**：某个模型在 `/v1/chat/completions` 能用，不代表网关在 Responses 上也供着它，
所以照样拿它打一次真请求再定。留空时依次跟随 `AGENT_SUMMARY_MODEL`、`AGENT_CHAT_MODEL`；
三个都没有时搜索工具不进模型的工具清单（其余三个不受影响），不会每次调用都失败。

搜索那一次是**额外的上游模型调用**，2026-09-23 实测单次 11~14 秒、输入约 8.8k token
（网关自己往里塞了上下文）。它与压缩摘要一样**由平台承担**：记进 `agent_model_calls`
（`purpose = 'web_search'`），不累进用户这一轮的结算，也不参与预扣。想知道花了多少，
按 `purpose = 'web_search'` 查那张表。

抓商品图只认亚马逊商品页（`/dp/` 或 `/gp/product/`），默认取主图 4 张、最多 8 张，
每张都走取网图那条落库路径，所以同样吃 `sync:asset-image-bytes` 与 `sync:user-media-bytes`
两个配额。亚马逊回验证码页时工具如实报错，不重试。

### 模型窗口与压缩触发点

压缩触发点 = `contextWindow − maxOutputTokens − bufferTokens`。

按模型的 128000 token 最大输出和上面的 8000 token 缓冲，三档模型的触发点为：

| 模型 | 窗口 | 压缩触发点 |
| --- | ---: | ---: |
| gpt-6-luna / gpt-6.2-sol / gpt-6-astra | 1000000 | 864000 |

每轮实际计费仍按上游真实用量结算；长会话接近窗口时，输入消耗可能显著增加。
摘要模型独立于对话模型，摘要每段不超过 32000 token，并按实际序列化文本及摘要模型的
剩余输入预算进一步收紧；单条超长消息会拆成多个连续片段摘要。

## 六、重启并核对

```sh
cd <checkout> && ./scripts/app-compose.sh up <project>
```

这只是带着新 env 重建容器，**不换镜像**。想连代码一起升级才用 `scripts/vps-deploy.sh`。

**镜像没变时 `up` 不会重建 bff / worker。** 按发布目录管理的部署（`releases/current` 存在）走 `rollout-runtime.sh`，
发现新旧都是同一个镜像就只输出 `Already serving …`，核对附属服务后返回，执行器照旧在跑，**改过的
`app.env` / `operator-config.json` 都没被读进去**（2026-10-31 测试环境实测）。`operator-config.json` 是目录挂载，
文件改了容器里看得到，但 BFF 只在启动时读一次。这时要让新配置生效：

- 改了 `app.env`：只能等下一次带新镜像的发布。env 是创建执行器时用 `--env-file` 注入的，重启现有容器仍是旧值。
- 只改了 `operator-config.json`：优先等下一次发布，发布会按排空协议换执行器。确实要立刻生效时，重启当前的
  `<project>-r…-bff` 和 `<project>-r…-worker` 会重新读挂载的文件，但必须先按发布用的排空协议让它们停接新活并空闲：
  对两个执行器各 `POST /internal/deployment/drain`，再轮询 `GET /internal/deployment/drain`，直到
  `draining`、`active == 0`、`safeToStop` 都满足（`scripts/rollout-runtime.sh` 里的 `control` 就是这么做的）。
  只查 `tasks` 表不够：免费对话不一定有任务行，却仍占着执行器。排空到重启完成之间没有执行器接请求，
  只在能接受短暂中断的环境这样做；生产上重启容器要 Nain 批准（见[发布手册](../agents/release.md)）。

改完用下面的 `/api/capabilities` 核对是否真的生效，不要只看命令退出码。

`app.env` 是 compose 的 `env_file`，整份注入容器；改完必须重建，`restart` 不重读。

核对三件事：

```sh
docker exec <bff> env | grep ^AGENT_
docker logs <bff> 2>&1 | grep capabilities.resolved | tail -1   # 每一项都应 source=file
curl -s <公开 API>/api/capabilities | grep -o '"agent:chat":[a-z]*'
```

## 七、冒烟

### 7.1 免费部署：匿名即可跑完整一轮

```sh
docker cp scripts/agent-smoke.ts <bff>:/tmp/
docker exec <bff> bun /tmp/agent-smoke.ts "画一只戴眼镜的橘猫，正方形"
```

期望看到 `toolStart → toolProgress → toolEnd → textDelta → turnEnd`，
`turnEnd` 里带 `usage:{inputTokens,outputTokens}`。**`usage` 为空就是第一步白做了，回去查网关。**

再确认没写任何积分流水：

```sql
select count(*) from tasks where kind = 'chat';   -- 免费部署应为 0
```

不开计费就不写任务行，也就没有流水。

### 7.2 muvloom 部署：必须登录

计费开着时匿名起轮返回 401，这是对的。完整一轮要一个有积分的真实账号，在浏览器里走：

1. 说一句话 → 看到逐字回复
2. 让它画一张 → 图落画布
3. 页脚显示耗时与消耗
4. 积分账本上出现**预扣**与**结算**两条流水
5. 故意让一轮失败 → 积分按原桶退回，页脚显示未扣费

不登录也能先验计费算术：

```sh
docker exec -e DATABASE_URL="$(docker exec <bff> printenv APP_DATABASE_URL)" <bff> bun -e '
const m = await import("/app/apps/bff/src/lib/private-overlay.ts");
const o = await m.loadPrivateBffOverlay();
console.log(Object.keys(o.taskHooks).sort().join(", "));
console.log(await o.taskHooks.chatPricing("<对话模型>"));
'
```

六个钩子应齐全：`chatPricing, finalizeTask, onUserCreated, reserveTask, runMaintenance, taskCredits`。
`chatPricing` 应返回 `{outputPriceRatio:5, outputReserveTokens:2000}`；
未登记的模型返回 `null`，起轮会被拒，这是预期行为。

## 八、会绊人的地方

- **迁移序号缺 0013**，是实施中预留未用造成的，journal 连续可用，**不要去补**。
- **私有计费包按包跑测试会假红**（见 #343），逐个文件跑才准，不要因此判定迁移有问题。
- **能力开了但 `AGENT_CHAT_MODEL` 没配，服务会在启动时直接拒绝**，这是刻意的，不是故障。
- **本次改动只碰 `public` schema**，没有新建 schema，`POSTGRES_EXTRA_SCHEMAS` 不用动。
  以后若私有迁移新建 schema，必须登记并重跑 provision，否则每日 `pg_dump` 全库失败。
- **`ark-video`（Seedance）与 `veo-video` 渠道当前是关的**，缺 `ARK_BASE_URL` / `VEO_API_KEY`。
  它们在 `channels.json` 里，但没有单价行，指过去会被拒。

## 九、拆旧协议的发布不能静默

协议改成「服务端不再接受旧形式」时（例：#312 把设备标识从 query 挪到请求头），发布前就开着的
标签页还在跑旧 bundle，它发出去的请求会被新服务端直接拒。而 `NOTIFY_UPDATE` 默认是关的
（见 `scripts/pages-deploy.sh` 顶部说明）：静默发布下这些标签页不会收到更新提示，只有等到用户
下一次自然刷新才换到新 bundle，中间这段时间它们一直是坏的。2026-09-15 就是这样坏的：
#312 上线后，发布前开着的标签页里智能体历史列表点不动（#367）。

所以**只要这次发布里有「服务端不再接受旧请求形式」的改动，就必须二选一**，且在发布前定好：

1. **服务端留一版兼容**：新形式为主，旧形式继续接受，下一版再拆。多数情况下这是单行改动，
   优先选它——开着的标签页不会坏，回滚也不用前后端协调。
2. **带更新提示发布**：在 `pages.env` 里给这一版打开
   `PAID_NOTIFY_UPDATE=true`（测试为 `TEST_NOTIFY_UPDATE=true`；直接跑 `scripts/pages-deploy.sh`
   时是 `NOTIFY_UPDATE=true`），共享生产 Pages 的所有域名会收到同一更新提示。顺序是**先发服务端再发前端**，
   这中间旧前端已经在被拒了，窗口越短越好；发完把相应键改回注释掉，免得下一次静默发布
   变成每次都弹提示。

默认的静默发布只适用于向后兼容的改动。前端这边 `openConversation` 现在只在 404 / 403 时忘掉
会话，其它失败会留着会话并报一句「这个会话读不回来」——那是兜底，不是可以静默拆协议的理由。

## 十、回滚

```sh
d=~/.config/ai-image-playground/apps/<project>
cp -a $d/operator-config.json.bak-agent-<ts> $d/operator-config.json
cp -a $d/app.env.bak-agent-<ts>              $d/app.env
cd <checkout> && ./scripts/app-compose.sh up <project>
```

只把 `agent:chat` 改回 `false` 也够：能力一关，路由整条拒绝，单价行与环境变量留着无害。

### Cached input settlement

The Agent SDK separates uncached input, cache reads and cache writes. The turn ledger restores
**total input** and also records `cachedInputTokens` (cache reads only). Output already includes
reasoning tokens. Do not add reasoning again or charge cache hits both as ordinary and cached input.

The private price row provides `cachedInputPriceRatio`. Settlement weights total input minus cache
reads at the ordinary rate, reads at that ratio, and output at its configured ratio. Cache writes
remain ordinary input under this product policy. Sum the whole turn before the existing integer-credit
rounding. Precharge remains conservative because cache hits are unknown before execution.

Overlay migration `0012_cached_input_pricing` adds the operator's 0–100% cached input rate and
settled cache counters. Default 0 preserves legacy deployments that did not bill cache reads;
configure each model explicitly before claiming a paid cache rate. The operator-approved rollout
sets Luna, Sol and Astra to 1 / 0.1 / 5 credits per thousand ordinary input / cache-read / output tokens.
Changing other fields through an older admin preserves the cached rate. Existing turns keep their
captured pricing; historical tasks are not rebilled.

A turn with only cached input still has known usage. If any conversation call lacks usage, the turn
must not expose partial totals as complete or calculate a refund from them; existing reservation
fallback applies. Individual call records remain available for diagnosis.
