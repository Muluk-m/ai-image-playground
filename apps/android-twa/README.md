# Muvloom Android TWA (`online.muvloom.app`)

基于 Google 官方 `com.google.androidbrowserhelper:androidbrowserhelper:2.5.0` 构建的轻量化 Android Trusted Web Activity（TWA）包装工程：

- 在安装了 Chrome / Edge 的设备上通过 `https://muvloom.online/.well-known/assetlinks.json` 校验域名归属，以无地址栏全屏独立窗口运行 `https://muvloom.online/image`。
- 在未安装 TWA 浏览器的国产 Android 机型上自动回退 `customtabs`（Custom Tabs 或系统默认浏览器），完整保留 OAuth 登录、参考图上传与文件下载能力。

## 构建与签名

签名密钥保存在仓库外，**禁止提交 `.keystore` / `.jks` 或密码到代码库**：

```sh
# 密钥与凭据默认路径（权限 600）：
# ~/.config/ai-image-playground/android/muvloom-twa.keystore
# ~/.config/ai-image-playground/android/signing.env
#
# signing.env 字段：
# TWA_KEYSTORE_FILE=...
# TWA_KEYSTORE_PASSWORD=...
# TWA_KEY_ALIAS=muvloom
# TWA_KEY_PASSWORD=...

# 构建签名 APK 并同步更新 apps/web/public/downloads/muvloom-android-v<ver>.apk 与 android.json
TWA_VERSION_NAME=1.0.0 TWA_VERSION_CODE=1 sh scripts/build-twa-apk.sh
```

若更换签名密钥，需同步更新 `apps/web/public/.well-known/assetlinks.json` 中的 `sha256_cert_fingerprints`。
