# 灵感库（探索页素材流）维护手册

适用于批量下架、恢复、新增灵感条目。单条操作直接用 Admin 后台「灵感库」即可。

## 数据与发布

- 条目在 `inspiration_items`，分类在 `inspiration_categories`。状态：`draft` / `published` / `archived`。
- 前台读 BFF `GET /api/inspirations/manifest`，只含 `published`；每次改状态或内容都会写 `operator_audits` 并生成新的
  `inspiration_publications` 版本。前台分类由已发布条目推导，某分类全部下架后自动消失。
- manifest 与图片都经 Cloudflare 缓存，改完最多约 5 分钟后前台才一致。
- `cover_key` / `image_key` 可以是 key，也可以是完整 URL：完整 `http(s)` URL 原样输出，否则拼 `PUBLIC_ASSET_BASE_URL`（`https://assets.muvloom.online`）。前端对 `assets.muvloom.online` 自动走 `/cdn-cgi/image/width=...,quality=85,format=jpeg/...` 缩略图变换，失败时回退原图。
- 「下架」= 改成 `archived`，记录、提示词、图片都保留，可随时恢复。已发布条目必须先下架才能删除；批量维护只下架，不硬删。

## 图片放哪里（重要）

- 公开素材统一存储在**公司 Cloudflare 账号的 R2 桶 `aip-public-assets`**（与 BFF 现有 S3 凭据同账号），通过个人 Cloudflare 账号上的只读代理 Worker（[`deploy/public-assets-worker/`](../../deploy/public-assets-worker/README.md)）以 **`https://assets.muvloom.online`** 对外分发。
- 单条新建/改图直接在 Admin 后台上传（`POST /internal/admin/inspirations/uploads` 返回公司 R2 预签名 PUT，落到 `inspirations/YYYY-MM-DD/<uuid>.<ext>`，保存后的公开地址为 `https://assets.muvloom.online/inspirations/...`）。批量新增走 `inspiration-add.ts`。
- `muvloom.online` zone 开启 Cloudflare Images Transformations，前端对 `assets.muvloom.online` 自动做 480px/1400px JPEG 缩放，Worker 内带边缘缓存且对 404/5xx 返回 `no-store`（避免 404 被长时间缓存）。
- 测试环境未配置公开素材桶（`PUBLIC_ASSET_BUCKET` / `PUBLIC_ASSET_BASE_URL` 为空），新图无法在测试环境走 BFF 上传。

## 脚本

都在 `apps/bff/scripts/`，默认 dry run，加 `--apply` 才写库，`--operator` 写审计。

- 参数解析是严格的：未知选项（含 `--key=x` 写法和拼错的选项）、带值选项缺值或值以 `-` 开头都会直接报错退出，不会写库。
- `inspiration-status.ts <ids.json> [--key remove] [--restore] [--apply]`：在一个事务里批量下架；`--restore` 把 `archived` 恢复为 `published`。
  `ids.json` 可以是 id 数组，或含多个列表的对象（用 `--key` 选）。`--apply` 时在事务内重新读取并锁定这些行，重复执行只会变更 0 条。
  `--restore` 只恢复**曾经发布过**（`published_at` 非空）且仍通过 Admin 发布校验（字段、渠道里有该模型、技能存在）的条目；
  从没发布过的草稿、下架期间被改坏的条目会列为 `blocked` 并保持下架，dry run 里就能看到原因。
- `inspiration-add.ts <dir> [--apply] [--publish]`：按 `<dir>/items.json` 建草稿，可选发布。`--apply` 通过 BFF 预签名 PUT 直传公司 R2 `aip-public-assets` 并写入 `https://assets.muvloom.online/inspirations/...` 地址，要在下面的「一次性容器」里跑。
  `items.json` 每项：`{ id, title, prompt, category, size, file, featured?, sort?, tags?, description? }`，`category` 必须是已有分类名，
  `sort` 越小越靠前（整数）。模型固定 `openai-compat` / `gpt-image-2.5-flare`。上传前先整体校验（字段类型、重复 id、文件、分类，
  `--publish` 时还会预跑发布校验含模型），有任何问题都不会上传。已存在的 id：本脚本建的同内容草稿会续跑，同内容已发布的跳过；
  归档条目、内容不同或别人建的草稿一律报冲突并中止——归档条目只能用 `inspiration-status.ts --restore` 显式恢复。
- `inspiration-migrate-to-public-assets.ts --source-hosts <h1,h2> [--extra-urls <u1,u2>] [--prefix inspirations/migrated] [--out-map <file>] [--apply]`：将历史外部图床（及可选的 `billing/` 收款码等）按真实图片魔数校验后幂等镜像到 `PUBLIC_ASSET_BUCKET`，并导出供 `inspiration-repoint.ts` 使用的 `map.json`。
- `inspiration-repoint.ts <map.json> [--apply] [--hosts <a,b>]`：批量改 `cover_key` / `image_key`（及可选的 `reference_images`），
  `map.json` 形如 `{ "<id>": { "cover": "<url>", "image": "<url>", "referenceImages"?: [{ "key": "<url>", "name": "<名称>" }] } }`。URL 必须是 https、域名在白名单里
  （默认只有 `assets.muvloom.online`，`--hosts` 覆盖）、不能带账号密码或端口，写库时存规范化后的形式。
  已发布条目先跑与 Admin 编辑相同的发布校验（需要容器里的渠道配置），dry run 会提前报出。`--apply` 在**一个事务**里完成：
  锁定 map 里的全部条目（含已指向目标的），期间任一条被改过就整体中止不写库；只改图片字段（未指定 `referenceImages` 的条目保留原有 `reference_images`），每条写一条
  `inspiration.update` 审计（含新旧 URL），最后刷新一次 publication。要么全改、要么全不改，可重复执行。
  单个 map 最多 1000 条，超过请拆成多个文件分批跑。

## 在生产 / 测试上运行

脚本只能在 VPS 的容器里跑（需要数据库），**不要读取或拷贝任何凭据**。`rendered` 配置（ADR 0035）下 `migrate` 只带 `migrate.env` 且仅在内部网络 `application-infra` 上，没有渠道密钥、对象存储配置与外网；涉及发布校验或对象存储配置（`inspiration-repoint`、`inspiration-status --restore`、`inspiration-add`）的脚本一律用一次性 `bff` 容器并把 `DATABASE_POOL_MAX` 收到 `1`（仅纯下架 `inspiration-status` 默认模式仍可用 `migrate`）。
测试环境把 `image-playground-paid`（muvloom 项目）换成 `image-playground-test`。

```sh
# 本机：把脚本和数据打成 bundle.tar（放在仓库外或 .gitignore 的临时目录，不要提交）
REL=$(ssh tx-vps "docker inspect image-playground-paid-admin-1 --format '{{index .Config.Labels \"com.docker.compose.project.working_dir\"}}'" | sed 's#/deploy$##')
IMG=$(ssh tx-vps "docker inspect image-playground-paid-admin-1 --format '{{.Config.Image}}'")
RUN="cd $REL && APP_IMAGE=$IMG scripts/app-compose.sh compose image-playground-paid run --rm -T --no-deps -e DATABASE_POOL_MAX=1 bff sh -c"
PREP='mkdir -p /tmp/b && tar -x -C /tmp/b && cp /tmp/b/inspiration-*.ts /app/apps/bff/scripts/ && cd /app/apps/bff &&'
ssh tx-vps "$RUN \"$PREP bun run scripts/inspiration-repoint.ts /tmp/b/map.json --operator <你的名字>\"" < bundle.tar
```

- `bff` 服务已同时接入 `application-infra`（数据库）与 `application`（外网），单次执行照上面 `compose ... run --rm -T --no-deps -e DATABASE_POOL_MAX=1 bff sh -c` 跑即可。
  需要连续交互分步跑多条命令（例如 `inspiration-add` 建草稿后立刻 `repoint`）时，可起一个带超时的长时一次性 `bff` 容器，用镜像自己的 entrypoint 执行：
  ```sh
  ssh tx-vps "cd $REL && APP_IMAGE=$IMG scripts/app-compose.sh compose image-playground-paid run -d --rm --no-deps -e DATABASE_POOL_MAX=1 --name insp-oneoff bff sleep 1800"
  ssh tx-vps "docker exec -i insp-oneoff /usr/local/bin/docker-entrypoint.sh sh -c '$PREP bun run scripts/...'" < bundle.tar
  ssh tx-vps "docker stop insp-oneoff"
  ```
  不要改 compose 文件、env 或正在运行的服务。

## 流程与验收

1. **先测试，后生产**；生产操作要有负责人明确同意。每一步先 dry run，核对数量（将改 N 条、缺失 0）再 `--apply`。
2. 验收：
   - `curl -s https://api.muvloom.online/api/inspirations/manifest?t=$(date +%s)`：条目数符合预期，下架的 id 不在、新增的 id 都在，版本号递增。
   - 新增条目的 `thumbnailUrl` 和 `imageUrl` 全部返回 200。
   - 打开 https://muvloom.online/explore ，桌面 1440 和手机 390 各滚完整个列表，不能有灰色空白卡片。
3. 回滚：
   - 恢复下架：`inspiration-status.ts ids.json --key remove --restore --apply`。
   - 撤掉新增：把新增 id 放进 `ids.json` 的另一个 key（如 `added`），`inspiration-status.ts ids.json --key added --apply`。
   - 图片坏了先立刻把相关条目下架，再查原因。
