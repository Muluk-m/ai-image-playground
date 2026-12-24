# Public Assets Worker（`assets.muvloom.online`）

将自有域名 `assets.muvloom.online` 的只读素材请求，经 AWS SigV4 签名转发至公司 Cloudflare 账号的 R2 桶（`aip-public-assets`），并在 `muvloom.online` 边缘通过 Cloudflare Cache API 缓存 7 天。

## 为什么需要这个 Worker

- Cloudflare R2 原生 Custom Domain 要求域名与 R2 桶同属一个 Cloudflare 账号。
- 生产环境的图片存储统一放在公司账号的 R2（`aip-public-assets`），而产品域名 `muvloom.online` 在独立账号下；通过本 Worker 代理后，浏览器只访问 `assets.muvloom.online`（同站、无第三方域名依赖、无 IPv6 差异），同时 BFF / Admin 后台仍直接用公司 R2 S3 凭据写入同一个桶。

## 首次部署与零停机切换步骤

1. **在公司 Cloudflare 账号创建只读 R2 API Token**：
   - 权限仅限 `Object Read Only`，作用域仅限 `aip-public-assets` 桶。
   - 记下 `R2_ENDPOINT`（`https://<company-account-id>.r2.cloudflarestorage.com`）、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`。
2. **在公司账号给 `aip-public-assets` 配置 CORS**：
   - 使用仓库根目录的 [deploy/r2-public-assets-cors.json](../r2-public-assets-cors.json)，供 Admin 后台浏览器预签名 `PUT` 上传使用。
3. **先把存量文件同步到公司账号 `aip-public-assets` 桶**：
   - 将当前 `assets.muvloom.online/billing/` 下的收款码/客服二维码，以及全部灵感库素材通过 `apps/bff/scripts/inspiration-migrate-to-public-assets.ts` 同步到公司 `aip-public-assets` 桶（确保 `billing/` 路径一致，切换后收款码不断）。
4. **在 `muvloom.online` Cloudflare 账号配置并部署 Worker（避免首次写 secret 报 `script_not_found` 及切换期 503）**：
   - 第一步：先无路由发布脚本壳，不触碰现有 `assets.muvloom.online`：
     ```sh
     cd deploy/public-assets-worker
     npx wrangler deploy --no-routes
     ```
   - 第二步：向已创建的 Worker 写入 3 个只读 R2 密钥：
     ```sh
     npx wrangler secret put R2_ENDPOINT
     npx wrangler secret put R2_ACCESS_KEY_ID
     npx wrangler secret put R2_SECRET_ACCESS_KEY
     ```
   - 第三步：在 `muvloom.online` 账号的 R2 桶面板解除旧 `assets.muvloom.online` Custom Domain 绑定，随后立刻绑定到已带密钥的 Worker：
     ```sh
     npx wrangler deploy
     ```
   - 验收：
     ```sh
     curl -fsS https://assets.muvloom.online/_health
     curl -fsSI https://assets.muvloom.online/billing/<现有二维码文件名>
     ```
5. **在 `muvloom.online` Zone 开启 Cloudflare Image Transformations**：
   - Cloudflare 控制台 → `muvloom.online` → **Images → Transformations** → 开启（每月前 5,000 次唯一变换免费）。
   - 验收：
     ```sh
     curl -fsSI "https://assets.muvloom.online/cdn-cgi/image/width=480,quality=85,format=jpeg/inspirations/migrated/<某张图>"
     ```
     确认返回 `HTTP/2 200` 且 `content-type: image/jpeg`。
6. **在生产库批量重指灵感记录**：
   - 按 [灵感库维护手册](../../docs/deploy/inspiration-maintenance.md) 用 `inspiration-repoint.ts` 执行 dry-run 与 `--apply`，最后发布新版前端与后端。
