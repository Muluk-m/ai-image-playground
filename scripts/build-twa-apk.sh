#!/bin/sh
set -eu

# Builds and signs the Muvloom Android TWA APK, verifies its signature,
# asset_statements JSON, and Digital Asset Links fingerprint consistency,
# then atomically writes the APK and release metadata to apps/web/public/downloads/.
#
# Signing credentials live outside the repository:
#   $XDG_CONFIG_HOME/ai-image-playground/android/signing.env
# (or TWA_KEYSTORE_FILE / TWA_KEYSTORE_PASSWORD / TWA_KEY_ALIAS / TWA_KEY_PASSWORD).

repo_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
twa_dir="$repo_root/apps/android-twa"
out_dir="$repo_root/apps/web/public/downloads"
assetlinks_file="$repo_root/apps/web/public/.well-known/assetlinks.json"

config_root=${XDG_CONFIG_HOME:-$HOME/.config}/ai-image-playground
signing_env=${TWA_SIGNING_ENV:-$config_root/android/signing.env}
if [ -z "${TWA_KEYSTORE_FILE:-}" ] && [ -f "$signing_env" ]; then
  # shellcheck source=/dev/null
  . "$signing_env"
fi

if [ -z "${TWA_KEYSTORE_FILE:-}" ] || [ -z "${TWA_KEYSTORE_PASSWORD:-}" ] || [ -z "${TWA_KEY_ALIAS:-}" ] || [ -z "${TWA_KEY_PASSWORD:-}" ]; then
  echo "Missing signing config. Provide $signing_env or TWA_KEYSTORE_* env vars." >&2
  exit 1
fi
if [ ! -f "$TWA_KEYSTORE_FILE" ]; then
  echo "Keystore file not found: $TWA_KEYSTORE_FILE" >&2
  exit 1
fi
keystore_dir=$(CDPATH= cd -- "$(dirname -- "$TWA_KEYSTORE_FILE")" && pwd)
TWA_KEYSTORE_FILE="$keystore_dir/$(basename -- "$TWA_KEYSTORE_FILE")"
case "$TWA_KEYSTORE_FILE" in
  "$repo_root"/*)
    echo "Refusing to use a keystore inside the git repository: $TWA_KEYSTORE_FILE" >&2
    exit 1
    ;;
esac
export TWA_KEYSTORE_FILE TWA_KEYSTORE_PASSWORD TWA_KEY_ALIAS TWA_KEY_PASSWORD

if [ -z "${JAVA_HOME:-}" ] || [ ! -d "$JAVA_HOME" ]; then
  if [ -x /usr/libexec/java_home ]; then
    JAVA_HOME=$(/usr/libexec/java_home 2>/dev/null || true)
    export JAVA_HOME
  fi
fi

if [ -z "${ANDROID_HOME:-}" ] && [ -d "$HOME/Library/Android/sdk" ]; then
  ANDROID_HOME="$HOME/Library/Android/sdk"
fi
if [ -z "${ANDROID_HOME:-}" ] || [ ! -d "$ANDROID_HOME" ]; then
  echo "ANDROID_HOME not found." >&2
  exit 1
fi
export ANDROID_HOME
export ANDROID_SDK_ROOT="$ANDROID_HOME"

pick_latest_tool() {
  tool_name=$1
  BUILD_TOOLS_DIR="$ANDROID_HOME/build-tools" TOOL_NAME="$tool_name" node -e '
    const fs = require("node:fs")
    const path = require("node:path")
    const root = process.env.BUILD_TOOLS_DIR
    const tool = process.env.TOOL_NAME
    if (!fs.existsSync(root)) process.exit(0)
    const parseVer = (name) => name.split(/[^0-9]+/).filter(Boolean).map((n) => Number.parseInt(n, 10))
    const cmp = (a, b) => {
      const va = parseVer(a)
      const vb = parseVer(b)
      const len = Math.max(va.length, vb.length)
      for (let i = 0; i < len; i += 1) {
        const diff = (va[i] || 0) - (vb[i] || 0)
        if (diff !== 0) return diff
      }
      return a.localeCompare(b)
    }
    const dirs = fs.readdirSync(root).sort(cmp).reverse()
    for (const dir of dirs) {
      const candidate = path.join(root, dir, tool)
      if (fs.existsSync(candidate)) {
        process.stdout.write(candidate)
        process.exit(0)
      }
    }
  '
}

gradle_bin=${GRADLE_BIN:-}
if [ -z "$gradle_bin" ]; then
  if [ -x "$twa_dir/gradlew" ]; then
    gradle_bin="$twa_dir/gradlew"
  elif command -v gradle >/dev/null 2>&1; then
    gradle_bin=$(command -v gradle)
  else
    gradle_bin=$(find "$HOME/.gradle/wrapper/dists" -path '*/bin/gradle' \( -type f -o -type l \) 2>/dev/null | sort | tail -n 1 || true)
  fi
fi
if [ -z "$gradle_bin" ] || [ ! -x "$gradle_bin" ]; then
  echo "Gradle binary not found. Install gradle >= 8.9 or set GRADLE_BIN." >&2
  exit 1
fi

# Verify Gradle version compatibility with AGP 8.7.3 (requires Gradle >= 8.9).
"$gradle_bin" --no-daemon --version | node -e '
  const fs = require("node:fs")
  const text = fs.readFileSync(0, "utf8")
  const match = text.match(/Gradle\s+(\d+)\.(\d+)/)
  if (!match) {
    console.error("Unable to parse Gradle version from --version output.")
    process.exit(1)
  }
  const major = Number.parseInt(match[1], 10)
  const minor = Number.parseInt(match[2], 10)
  if (major < 8 || (major === 8 && minor < 9)) {
    console.error("Gradle " + major + "." + minor + " is too old for AGP 8.7.3 (require >= 8.9).")
    process.exit(1)
  }
'

apksigner=$(pick_latest_tool apksigner)
if [ -z "$apksigner" ] || [ ! -x "$apksigner" ]; then
  echo "apksigner not found under $ANDROID_HOME/build-tools; refusing to ship unverified APK." >&2
  exit 1
fi

aapt2=$(pick_latest_tool aapt2)
if [ -z "$aapt2" ] || [ ! -x "$aapt2" ]; then
  echo "aapt2 not found under $ANDROID_HOME/build-tools; refusing to ship unverified APK." >&2
  exit 1
fi

raw_version_name=${TWA_VERSION_NAME:-1.0.0}
raw_version_code=${TWA_VERSION_CODE:-1}
version_name=$(RAW_VERSION_NAME="$raw_version_name" node -e '
  const v = process.env.RAW_VERSION_NAME || ""
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(v) || v.includes("..")) {
    console.error("Invalid TWA_VERSION_NAME (expected filename-safe version like 1.0.0):", JSON.stringify(v))
    process.exit(1)
  }
  process.stdout.write(v)
')
version_code=$(RAW_VERSION_CODE="$raw_version_code" node -e '
  const raw = (process.env.RAW_VERSION_CODE || "").trim()
  if (!/^[0-9]+$/.test(raw)) {
    console.error("Invalid TWA_VERSION_CODE (expected positive integer):", JSON.stringify(raw))
    process.exit(1)
  }
  const n = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(n) || n < 1 || n > 2100000000) {
    console.error("TWA_VERSION_CODE out of range (1..2100000000):", raw)
    process.exit(1)
  }
  process.stdout.write(String(n))
')
export TWA_VERSION_NAME="$version_name"
export TWA_VERSION_CODE="$version_code"

(
  cd "$twa_dir"
  "$gradle_bin" --no-daemon assembleRelease \
    "-PtwaVersionName=$version_name" \
    "-PtwaVersionCode=$version_code"
)

apk_src="$twa_dir/app/build/outputs/apk/release/app-release.apk"
if [ ! -f "$apk_src" ]; then
  echo "Expected signed release APK at $apk_src" >&2
  exit 1
fi

# 1. Verify APK v1/v2/v3 signature and validate the full Digital Asset Links statement.
cert_out=$("$apksigner" verify --print-certs "$apk_src")
cert_hex=$(printf '%s\n' "$cert_out" | sed -n 's/^Signer #1 certificate SHA-256 digest: //p' | head -n 1 | tr '[:lower:]' '[:upper:]')
if [ -z "$cert_hex" ]; then
  echo "Failed to extract signer SHA-256 digest from apksigner output." >&2
  exit 1
fi
cert_colon=$(printf '%s' "$cert_hex" | sed 's/\(..\)/\1:/g; s/:$//')
ASSETLINKS_FILE="$assetlinks_file" CERT_COLON="$cert_colon" node -e '
  const fs = require("node:fs")
  const file = process.env.ASSETLINKS_FILE
  const cert = (process.env.CERT_COLON || "").toUpperCase()
  const statements = JSON.parse(fs.readFileSync(file, "utf8"))
  const matched = Array.isArray(statements) && statements.some((entry) => {
    const rels = entry && Array.isArray(entry.relation) ? entry.relation : []
    const target = entry && entry.target && typeof entry.target === "object" ? entry.target : null
    const fps = target && Array.isArray(target.sha256_cert_fingerprints)
      ? target.sha256_cert_fingerprints.map((s) => String(s).toUpperCase())
      : []
    return (
      target !== null &&
      rels.includes("delegate_permission/common.handle_all_urls") &&
      target.namespace === "android_app" &&
      target.package_name === "online.muvloom.app" &&
      fps.includes(cert)
    )
  })
  if (!matched) {
    console.error("assetlinks.json (" + file + ") has no valid statement for online.muvloom.app with cert " + cert)
    process.exit(1)
  }
'

# 2. Verify string/asset_statements inside the compiled APK is valid JSON pointing at muvloom.online.
# Pipe via stdin to avoid execve E2BIG on large resource dumps, and accept any aapt2 value tag
# such as () or (string8) / (string16).
"$aapt2" dump resources "$apk_src" | node -e '
  const fs = require("node:fs")
  const dump = fs.readFileSync(0, "utf8")
  const match = dump.match(/string\/asset_statements[^\n]*\n\s*(?:\([^)]*\)\s*)+"(.*)"\s*$/m)
  if (!match) {
    console.error("Could not find string/asset_statements in compiled APK resources.")
    process.exit(1)
  }
  const raw = match[1].includes("\\\"") ? match[1].replace(/\\"/g, "\"") : match[1]
  const parsed = JSON.parse(raw)
  if (!Array.isArray(parsed) || parsed[0]?.target?.site !== "https://muvloom.online") {
    console.error("Invalid asset_statements JSON in APK:", raw)
    process.exit(1)
  }
'

if command -v sha256sum >/dev/null 2>&1; then
  sha256=$(sha256sum "$apk_src" | awk '{print $1}')
else
  sha256=$(shasum -a 256 "$apk_src" | awk '{print $1}')
fi

size_bytes=$(wc -c < "$apk_src" | tr -d ' ')
filename="muvloom-android-v${version_name}.apk"
mkdir -p "$out_dir"

# Serialize writes to $out_dir across concurrent invocations via a portable lock dir.
# Both files are committed and deployed together as a single immutable Pages release.
lock_dir="$out_dir/.build-twa.lock"
if ! mkdir "$lock_dir" 2>/dev/null; then
  echo "Another build-twa-apk.sh run is updating $out_dir ($lock_dir exists)." >&2
  exit 1
fi
tmp_apk="$out_dir/.tmp-${filename}.$$"
tmp_meta="$out_dir/.tmp-android.json.$$"
trap 'rm -f "$tmp_apk" "$tmp_meta"; rmdir "$lock_dir" 2>/dev/null || true' EXIT

# Read previous release filename under the lock so concurrent builds cannot read stale state.
prev_filename=""
if [ -f "$out_dir/android.json" ]; then
  prev_filename=$(META_FILE="$out_dir/android.json" node -e '
    const fs = require("node:fs")
    try {
      const meta = JSON.parse(fs.readFileSync(process.env.META_FILE, "utf8"))
      if (typeof meta.filename === "string" && /^muvloom-android-v[0-9A-Za-z][0-9A-Za-z._-]*\.apk$/.test(meta.filename) && !meta.filename.includes("..")) {
        process.stdout.write(meta.filename)
      }
    } catch {}
  ')
fi

cp "$apk_src" "$tmp_apk"
updated_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
OUT_META="$tmp_meta" \
  META_VERSION="$version_name" \
  META_VERSION_CODE="$version_code" \
  META_FILENAME="$filename" \
  META_SIZE="$size_bytes" \
  META_SHA256="$sha256" \
  META_UPDATED_AT="$updated_at" \
  node -e '
    const fs = require("node:fs")
    const payload = {
      version: process.env.META_VERSION,
      versionCode: Number.parseInt(process.env.META_VERSION_CODE, 10),
      packageId: "online.muvloom.app",
      filename: process.env.META_FILENAME,
      url: "/downloads/" + process.env.META_FILENAME,
      sizeBytes: Number.parseInt(process.env.META_SIZE, 10),
      sha256: process.env.META_SHA256,
      minAndroid: "7.0",
      updatedAt: process.env.META_UPDATED_AT,
    }
    fs.writeFileSync(process.env.OUT_META, JSON.stringify(payload, null, 2) + "\n", "utf8")
  '

mv -f "$tmp_apk" "$out_dir/$filename"
mv -f "$tmp_meta" "$out_dir/android.json"

for existing in "$out_dir"/muvloom-android-v*.apk; do
  [ -e "$existing" ] || continue
  base=$(basename -- "$existing")
  if [ "$base" != "$filename" ] && [ "$base" != "$prev_filename" ]; then
    rm -f "$existing"
  fi
done
rmdir "$lock_dir" 2>/dev/null || true
trap - EXIT

echo "Built and verified $out_dir/$filename (${size_bytes} bytes, sha256=${sha256}, cert=${cert_colon})"
