# 产品分析埋点规范（PostHog）

Muvloom 的产品分析统一上报到 PostHog。本文是事件命名、属性、用户识别、隐私和环境隔离的唯一规范；
事件目录的代码来源是 [`packages/shared/src/analytics.ts`](../../packages/shared/src/analytics.ts) 的 `ANALYTICS_EVENTS`，
新增事件先登记到那里，再接代码，再更新本文和 PostHog 里的事件描述。

## 1. 开关与配置

上报要同时满足两个条件，缺一个就整套空操作（前端不加载 SDK，服务端不发任何请求）：

| 条件 | 位置 | 说明 |
| --- | --- | --- |
| 部署配了 PostHog 项目 | `deploy/deployments/<部署>.json` 的 `analytics.posthog` | `projectKey`（`phc_` 开头的公开 key）与 `host`。发布时渲染成 bff/worker 的 `POSTHOG_PROJECT_API_KEY`、`POSTHOG_HOST`、`POSTHOG_ENVIRONMENT`（= 部署名）。 |
| 后台打开运营开关 | Admin「运营配置」`analytics:product` | 热切换，关掉后服务端立即停发，前端下次打开页面不再加载 SDK。 |

会话录屏另有开关 `analytics:session-replay`（默认关，依赖 `analytics:product`）。

前端不读构建期环境变量：它从 `/api/capabilities` 的 `analytics` 字段拿到 `{ projectKey, host, environment, sessionReplay }`，
没有这个字段就不上报。所以同一个前端包发到多个域名、测试和生产也不会串。

`phc_` 项目 key 是 PostHog 设计上公开给浏览器的 key，可以写进部署描述。**个人 API key（`phx_`）是密钥，绝不进仓库、日志或前端。**

## 2. 环境隔离

- 生产（`prod.json`）接 PostHog 项目「Muvloom」。
- 测试环境（`test.json`）默认不配，不上报。要在测试环境验证埋点时，**另建一个 PostHog 项目**（例如「Muvloom Test」）
  把它的 key 配进 `test.json`，不要和生产共用项目。
- 每个事件都带 `environment` 属性（`prod` / `test`），即使误配到同一项目，看板也能按它过滤。

## 3. 命名规范

- 事件名：`snake_case`，`对象_动作（过去式）`，例如 `generation_submitted`、`order_paid`。对象在前，便于按前缀归类。
- 属性名：`snake_case`；布尔用 `is_` / `has_` 前缀；时长以 `_ms` 结尾；金额以 `_cents` 结尾；计数以 `_count` 结尾。
- 枚举值用代码里已有的取值（模型 id、入口 `entry`、错误类型 `error_type`），不另造中文枚举。
- PostHog 自带事件（`$pageview`、`$pageleave`、`$identify`）保留原名。
- 一个业务结果只有一个事件。不要为同一件事在前端和服务端各发一份。

## 4. 前端与服务端的分工

| 类型 | 由谁发 | 原因 |
| --- | --- | --- |
| 结果：注册、登录、生成提交/成功/失败/取消、Agent 消息受理、下单、付款申报、付款成功 | 服务端 | 以数据库提交为准；不受广告拦截、断网、关页影响；能拿到实扣积分 |
| 浏览与意图：页面浏览/离开、看到定价、弹出登录框 | 前端 | 只有浏览器知道 |

服务端事件的约束：

- 在**事务提交之后**发（任务提交走 `afterTaskCommitted`，任务终态走 `afterTaskFinished`，订单在接口返回前）。
- 只进内存队列，每 10 秒或攒满 200 条批量 POST `/batch/`，5 秒超时；失败只记一条节流的 warn，事件丢弃，不重试、不抛错、不阻塞业务。
- 进程退出时先等进行中的上报（查实扣积分最多 2 秒，超时按 `credits_charged: null` 上报），再把队列发完，总共最多 7 秒（2 秒查账 + 5 秒请求超时），之后才关数据库；同时在查的账最多 20 条，计费端卡住时直接按 null 上报。PostHog 一直不可达时退出会丢事件，属尽力而为。
- 业务唯一键（任务 id、订单 id）生成确定的事件 `uuid`，配合业务时刻做 `timestamp`，重放的上报会被 PostHog 合并。
- 没有登录用户（匿名设备）的服务端事件不发。

## 5. 用户识别

- `distinct_id` = 内部用户 id（`users.id`）。不用邮箱、用户名或昵称。
- 前端：`person_profiles: 'identified_only'`。启动拿到登录用户后 `identify(user.id)`，匿名期间的浏览自动并到这个人身上；
  退出登录成功后 `reset()`，下一个人从新的匿名 id 开始。会话过期不 reset（还是同一个人）。
- 服务端事件直接用 `user.id` 作 `distinct_id`，与前端 identify 后是同一个人。
- 人物属性（person properties），只写度量性质的字段：

| 属性 | 写法 | 来源 |
| --- | --- | --- |
| `signup_method` | `$set_once` | 注册（`password` / OAuth 提供方） |
| `signed_up_at` | `$set_once` | 注册时刻 |
| `is_paying` | `$set` | 付款成功 |
| `first_paid_at` | `$set_once` | 首次付款成功 |
| `last_paid_at` | `$set` | 每次付款成功 |

- 目前没有团队/工作区实体，不用 PostHog groups。企业域名（飞书登录）将来要单独分析时，再按企业账号加 group。

## 6. 通用属性

| 属性 | 前端 | 服务端 | 说明 |
| --- | --- | --- | --- |
| `environment` | ✓ | ✓ | 部署名 `prod` / `test` |
| `app_version` | ✓ | ✓ | 前端为显示版本号，服务端为镜像提交 |
| `event_source` | `web` | `server` | 区分来源 |
| `platform` | `web` / `pwa` | — | 是否以安装应用方式打开 |
| `$current_url` 等 | ✓ | — | 只保留 `utm_*` 与 `ref` 查询参数，去掉片段 |

## 7. 事件目录

| 事件 | 来源 | 触发时机 | 主要属性 |
| --- | --- | --- | --- |
| `$pageview` / `$pageleave` | 前端 | 每次 SPA 地址变化 / 离开页面 | `$pathname`（`/image`、`/explore`、`/assets`、`/tools/<工具>`、`/p/<项目>`、`/pricing`…） |
| `pricing_viewed` | 前端 | 定价页或定价弹层出现 | `surface`: `page` / `sheet` |
| `login_prompt_shown` | 前端 | 弹出登录框 | `reason`: `gated-action` / `session-expired` … |
| `user_signed_up` | 服务端 | 邮箱注册成功，或首次 OAuth 登录建号 | `method`: `password` / `oauth`，`oauth_provider`，`has_referral` |
| `user_logged_in` | 服务端 | 已有账号登录成功 | `method`，`oauth_provider` |
| `generation_submitted` | 服务端 | 生成任务落库并完成积分预扣（不含调用方自带事务的确认生成，见下） | `task_id`、`model`、`provider`、`media_type`（`image`/`video`）、`entry`、`is_agent`、`in_project`、`input_image_count`、`has_mask`、`output_count`、`size`、`quality`、`credits_reserved` |
| `generation_completed` | 服务端 | 生成任务成功终态提交后 | `task_id`、`model`、`media_type`、`is_agent`、`duration_ms`、`queue_ms`、`run_ms`、`output_count`、`credits_charged`、`upstream_invocation_count` |
| `generation_failed` | 服务端 | 生成任务失败终态提交后 | 同上，另有 `error_type`、`upstream_status`；`credits_charged` 通常为 0（已退款） |
| `generation_cancelled` | 服务端 | 任务被取消 | `task_id`、`is_agent`、`cancel_reason` |
| `agent_message_sent` | 服务端 | 对话式 Agent 受理一条用户消息（开轮、排队或确认） | `conversation_id`、`outcome`、`surface`、`experience`、`mode`、`reference_count`、`has_canvas`、`production`、`clarification_answer`、`text_length_bucket` |
| `order_created` | 服务端 | 创建订阅或充值订单 | `order_id`、`order_kind`、`plan_id`、`period_months`、`amount_cents`、`recharge_credits` |
| `order_payment_claimed` | 服务端 | 用户点「我已付款」，进入人工核款 | 同上 |
| `order_paid` | 服务端 | 运营核款确认，订单完成 | 同上，另有 `subscription_action` |

`entry` 取值（`packages/shared/src/image-tier.ts`）：`web-direct`（创作页直出）、`agent`（对话 Agent）、`stage`（画布节点）、
`batch`（批量套用）、`look`（模板 Look）、`cli-strict`（CLI）。功能使用率直接按 `entry` 和 `media_type` 拆。

`generation_submitted` 不覆盖「调用方自带事务」的提交（Agent 确认卡生成）：那时看不到外层事务是否提交。
所以**成功率用 `generation_completed / (generation_completed + generation_failed)` 计算**，不要用 completed / submitted。

## 8. 隐私

- 不上报：提示词与对话正文、参考图与产物的地址或内容、邮箱、用户名、昵称、收款账户、流水号、付款备注。
  文字只报长度档（`text_length_bucket`）。
- PostHog 默认按浏览器 IP 解析国家/城市（GeoIP），原始 IP 存在事件上。不想保留 IP 时在项目设置里打开
  「Discard client IP data」（会失去地区分析）。服务端事件带 `$geoip_disable`，不会把服务器所在地当成用户所在地。
- 服务端只接受标量属性，对象和数组在入队前丢弃，防止把整段请求塞进事件。
- 前端关闭 autocapture、热图、死点击、异常捕获、问卷、产品导览、Web 实验与功能开关，只发本目录里的事件。
- 浏览器开了「请勿追踪」（DNT）或全局隐私控制（GPC）时不加载 SDK。
- 地址类属性去掉查询参数（只留 `utm_*`、`ref`）和片段：登录回跳、邀请码、OAuth `code` 都可能在里面。
- 会话录屏默认关；打开后页面上所有文字和输入框一律打码（含已发送的提示词与 Agent 对话），`img`/`video`/`canvas`/`picture` 整块遮住，只用来看交互路径。
- 前端发送前清洗 URL：`$current_url`、`$referrer`、首访与会话入口 URL（含 `$set`/`$set_once` 里的）只保留 `utm_*` 与 `ref`，去掉 hash。
- 隐私政策（`apps/web/src/i18n/locales/*/legal.json`）在打开 `analytics:product` 之前要补「产品分析」说明，见 PR 描述里的建议文案。

## 9. 指标口径（PostHog 看板）

| 指标 | 口径 |
| --- | --- |
| DAU / WAU / MAU | `$pageview` 的独立用户数（日/周/月）；登录用户另看 `generation_submitted` 的独立用户 |
| 新注册 | `user_signed_up` 次数，按 `method` 拆 |
| 生图提交数 | `generation_submitted`，按 `model`、`entry`、`media_type` 拆 |
| 生成成功率 | `generation_completed / (generation_completed + generation_failed)` |
| 失败原因 | `generation_failed` 按 `error_type` 拆 |
| 平均耗时 | `generation_completed` 的 `duration_ms` 均值与 P90，按 `model` 拆 |
| 积分消耗 | `generation_completed` 的 `credits_charged` 求和，按 `model`、`media_type` 拆 |
| 激活漏斗 | `$pageview` → `user_signed_up` → `generation_completed` → 第二次 `generation_completed`（7 天窗口） |
| 付费漏斗 | `pricing_viewed` → `order_created` → `order_payment_claimed` → `order_paid`（14 天窗口） |
| 留存 | 起始事件首次 `generation_completed`，回访事件 `generation_submitted`，看 D1/D7/D30 |
| 功能使用率 | 按 `entry` 拆生成用户数；`agent_message_sent` 用户数；`/assets`、`/explore`、`/p/*` 页面浏览用户数 |

PostHog 侧（项目 `Muvloom`，US 区）已建好三个看板，所有图表都只看 `environment = prod`：

- 「Muvloom 核心大盘」：DAU/WAU/MAU、新注册、生成提交数、成功率、失败原因、按模型成功/失败、耗时、积分消耗。
- 「Muvloom 增长与付费」：激活漏斗、付费漏斗、日留存与周留存、付款订单与金额、创作者生命周期。
- 「Muvloom 功能使用」：功能使用率（占周活跃）、各入口生成用户、入口占比、Agent 使用、页面访问、登录拦截原因。

另有 cohort「付费用户」（`is_paying = true`）、「活跃创作者」（近 7 天 ≥3 次 `generation_completed`）、「已注册未激活」，
以及 action「生成结束（成功或失败）」「核心创作行为」。改口径时同步改看板和本文。

## 10. 新增事件的流程

1. 在 `ANALYTICS_EVENTS` 登记名字、来源和属性说明。
2. 服务端事件用 `captureServerEvent`（`apps/bff/src/lib/analytics.ts`），只在提交后调用；前端事件用 `trackEvent`（`apps/web/src/lib/analytics.ts`）。
3. 更新本文事件目录与口径。
4. 在 PostHog「Data management → Events」里给新事件写同样的描述。
