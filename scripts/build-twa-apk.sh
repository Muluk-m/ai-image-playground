#!/bin/sh
set -eu

# Builds and signs the Muvloom Android TWA APK, verifies its signature,
# asset_statements JSON, and Digital Asset Links fingerprint consistency,
# then writes both the APK and release metadata to apps/web/public/downloads/.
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

gradle_bin=${GRADLE_BIN:-}
if [ -z "$gradle_bin" ]; then
  if command -v gradle >/dev/null 2>&1; then
    gradle_bin=$(command -v gradle)
  else
    gradle_bin=$(find "$HOME/.gradle/wrapper/dists" -path '*/bin/gradle' \( -type f -o -type l \) 2>/dev/null | sort | tail -n 1 || true)
  fi
fi
if [ -z "$gradle_bin" ] || [ ! -x "$gradle_bin" ]; then
  echo "Gradle binary not found. Install gradle or set GRADLE_BIN." >&2
  exit 1
fi

apksigner=$(find "$ANDROID_HOME/build-tools" -name apksigner \( -type f -o -type l \) 2>/dev/null | sort | tail -n 1 || true)
if [ -z "$apksigner" ] || [ ! -x "$apksigner" ]; then
  echo "apksigner not found under $ANDROID_HOME/build-tools; refusing to ship unverified APK." >&2
  exit 1
fi

aapt2=$(find "$ANDROID_HOME/build-tools" -name aapt2 \( -type f -o -type l \) 2>/dev/null | sort | tail -n 1 || true)
if [ -z "$aapt2" ] || [ ! -x "$aapt2" ]; then
  echo "aapt2 not found under $ANDROID_HOME/build-tools; refusing to ship unverified APK." >&2
  exit 1
fi

version_name=${TWA_VERSION_NAME:-1.0.0}
version_code=${TWA_VERSION_CODE:-1}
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

# 1. Verify APK v1/v2/v3 signature and compare cert SHA-256 against assetlinks.json.
cert_out=$("$apksigner" verify --print-certs "$apk_src")
cert_hex=$(printf '%s\n' "$cert_out" | sed -n 's/^Signer #1 certificate SHA-256 digest: //p' | head -n 1 | tr '[:lower:]' '[:upper:]')
if [ -z "$cert_hex" ]; then
  echo "Failed to extract signer SHA-256 digest from apksigner output." >&2
  exit 1
fi
cert_colon=$(printf '%s' "$cert_hex" | sed 's/\(..\)/\1:/g; s/:$//')
if [ ! -f "$assetlinks_file" ] || ! grep -Fq "$cert_colon" "$assetlinks_file"; then
  echo "APK signing fingerprint ($cert_colon) does not match $assetlinks_file." >&2
  exit 1
fi

# 2. Verify string/asset_statements inside the compiled APK is valid JSON pointing at muvloom.online.
res_dump=$("$aapt2" dump resources "$apk_src")
RES_DUMP="$res_dump" node -e '
  const dump = process.env.RES_DUMP || ""
  const match = dump.match(/string\/asset_statements[^\n]*\n\s*\(\)\s+"(.+)"\s*$/m)
  if (!match) {
    console.error("Could not find string/asset_statements in compiled APK resources.")
    process.exit(1)
  }
  const raw = match[1].replace(/\\"/g, "\"")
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
rm -f "$out_dir"/muvloom-android-v*.apk
cp "$apk_src" "$out_dir/$filename"

updated_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
cat > "$out_dir/android.json" <<EOF
{
  "version": "${version_name}",
  "versionCode": ${version_code},
  "packageId": "online.muvloom.app",
  "filename": "${filename}",
  "url": "/downloads/${filename}",
  "sizeBytes": ${size_bytes},
  "sha256": "${sha256}",
  "minAndroid": "7.0",
  "updatedAt": "${updated_at}"
}
EOF

echo "Built and verified $out_dir/$filename (${size_bytes} bytes, sha256=${sha256}, cert=${cert_colon})"
