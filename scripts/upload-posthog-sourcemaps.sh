#!/bin/sh
set -eu

# Injects PostHog chunk IDs into built web JS bundles, uploads hidden .map files to PostHog,
# and removes every .map file from dist before Cloudflare Pages deploys it.
#
# Non-blocking by design: an outage or misconfiguration in PostHog must never block a production
# Pages rollout or rollback. Cleanup always runs on EXIT/INT/TERM so .map files can never leak.

dist_dir=${1:-}
if [ -z "$dist_dir" ] || [ ! -d "$dist_dir" ]; then
  echo "Usage: $0 <dist-dir>" >&2
  exit 1
fi

work_dir=""
cleanup() {
  find "$dist_dir" -type f -name '*.map' -delete 2>/dev/null || true
  if [ -n "$work_dir" ] && [ -d "$work_dir" ]; then
    rm -rf "$work_dir" 2>/dev/null || true
  fi
}
on_signal() {
  sig=$1
  cleanup
  trap - "$sig" EXIT
  kill -"$sig" "$$"
}
trap cleanup EXIT
trap 'on_signal INT' INT
trap 'on_signal TERM' TERM

api_key=${POSTHOG_CLI_API_KEY:-${POSTHOG_CLI_TOKEN:-}}
project_id=${POSTHOG_CLI_PROJECT_ID:-${POSTHOG_CLI_ENV_ID:-}}
host=${POSTHOG_CLI_HOST:-https://us.posthog.com}

if [ -z "$api_key" ] || [ -z "$project_id" ]; then
  echo "PostHog sourcemap upload skipped: POSTHOG_CLI_API_KEY or POSTHOG_CLI_PROJECT_ID is not set."
  exit 0
fi

set --
for subdir in assets website-assets; do
  candidate="$dist_dir/$subdir"
  if [ -d "$candidate" ] && find "$candidate" -type f -name '*.map' | grep -q .; then
    set -- "$@" "$candidate"
  fi
done

if [ "$#" -eq 0 ]; then
  echo "PostHog sourcemap upload skipped: no .map files found in $dist_dir/assets or $dist_dir/website-assets."
  exit 0
fi

POSTHOG_CLI_VERSION="0.20.2"
os=$(uname -s)
arch=$(uname -m)
case "$os:$arch" in
  Linux:x86_64)
    artifact="posthog-cli-x86_64-unknown-linux-musl.tar.gz"
    expected_sha="e77067612200aa1613062b9c3934e96b2aef1987340330581efa8c77db8bf124"
    ;;
  Linux:aarch64|Linux:arm64)
    artifact="posthog-cli-aarch64-unknown-linux-musl.tar.gz"
    expected_sha="d098760f4d835abe6fbda9f30ff75e4535420874dc5172502cb6ba52dc2fe261"
    ;;
  Darwin:arm64)
    artifact="posthog-cli-aarch64-apple-darwin.tar.gz"
    expected_sha="6c5c6dda4d74f3b1fcaa923415ad4bd398b3ecf781a90117e01f0ab367a0e056"
    ;;
  Darwin:x86_64)
    artifact="posthog-cli-x86_64-apple-darwin.tar.gz"
    expected_sha="91c849ad91c8cba7d431a3b8986156bd967b8524b8af3cb59b78ee72b429b607"
    ;;
  *)
    echo "::warning::PostHog sourcemap upload skipped: unsupported platform $os/$arch"
    exit 0
    ;;
esac

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    return 1
  fi
}

if ! work_dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/posthog-cli.XXXXXX" 2>/dev/null); then
  echo "::warning::Failed to create temp directory for posthog-cli; skipping sourcemap upload."
  exit 0
fi

archive="$work_dir/$artifact"
url_primary="https://releases.posthog.com/posthog-cli/v${POSTHOG_CLI_VERSION}/${artifact}"
url_fallback="https://github.com/PostHog/posthog/releases/download/posthog-cli/v${POSTHOG_CLI_VERSION}/${artifact}"
if ! curl -fsSL --retry 2 --max-time 60 -o "$archive" "$url_primary" 2>/dev/null &&
   ! curl -fsSL --retry 2 --max-time 60 -o "$archive" "$url_fallback"; then
  echo "::warning::Failed to download posthog-cli v${POSTHOG_CLI_VERSION}; skipping sourcemap upload."
  exit 0
fi

actual_sha=$(sha256_of "$archive" 2>/dev/null || true)
if [ "$actual_sha" != "$expected_sha" ]; then
  echo "::warning::posthog-cli v${POSTHOG_CLI_VERSION} SHA256 mismatch (got '$actual_sha'); skipping sourcemap upload."
  exit 0
fi

if ! tar -xzf "$archive" -C "$work_dir"; then
  echo "::warning::Failed to extract posthog-cli archive; skipping sourcemap upload."
  exit 0
fi

cli_bin="$work_dir/posthog-cli"
if [ ! -f "$cli_bin" ]; then
  cli_bin=$(find "$work_dir" -type f -name 'posthog-cli' | head -n 1 || true)
fi
if [ -z "$cli_bin" ] || [ ! -f "$cli_bin" ] || ! chmod +x "$cli_bin"; then
  echo "::warning::posthog-cli binary missing or not executable after extraction; skipping sourcemap upload."
  exit 0
fi

# Isolate env so unrelated deploy credentials (e.g. CLOUDFLARE_API_TOKEN) are never exposed to posthog-cli.
# Enforce a bounded per-command timeout so a stalled PostHog network call can never exhaust the CI job timeout.
cli_timeout=${POSTHOG_CLI_TIMEOUT:-120}
run_posthog_cli() {
  if command -v timeout >/dev/null 2>&1; then
    timeout "$cli_timeout" env -i \
      PATH="$PATH" \
      HOME="${HOME:-$work_dir}" \
      POSTHOG_CLI_API_KEY="$api_key" \
      POSTHOG_CLI_PROJECT_ID="$project_id" \
      POSTHOG_CLI_HOST="$host" \
      "$cli_bin" "$@"
  elif command -v gtimeout >/dev/null 2>&1; then
    gtimeout "$cli_timeout" env -i \
      PATH="$PATH" \
      HOME="${HOME:-$work_dir}" \
      POSTHOG_CLI_API_KEY="$api_key" \
      POSTHOG_CLI_PROJECT_ID="$project_id" \
      POSTHOG_CLI_HOST="$host" \
      "$cli_bin" "$@"
  else
    env -i \
      PATH="$PATH" \
      HOME="${HOME:-$work_dir}" \
      POSTHOG_CLI_API_KEY="$api_key" \
      POSTHOG_CLI_PROJECT_ID="$project_id" \
      POSTHOG_CLI_HOST="$host" \
      "$cli_bin" "$@"
  fi
}

for target_dir in "$@"; do
  echo "Injecting PostHog chunk IDs in $target_dir..."
  if ! run_posthog_cli sourcemap inject --directory "$target_dir"; then
    echo "::warning::posthog-cli sourcemap inject failed for $target_dir; continuing deploy without remaining sourcemaps."
    exit 0
  fi

  echo "Uploading PostHog sourcemaps from $target_dir (project $project_id)..."
  if ! run_posthog_cli sourcemap upload --directory "$target_dir" --delete-after; then
    echo "::warning::posthog-cli sourcemap upload failed for $target_dir; continuing deploy without remaining sourcemaps."
    exit 0
  fi
done

echo "✓ Uploaded PostHog sourcemaps and removed local .map files."
