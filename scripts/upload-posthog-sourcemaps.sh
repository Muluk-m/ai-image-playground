#!/bin/sh
set -eu

# Injects PostHog chunk IDs into built web JS bundles, uploads hidden .map files to PostHog,
# and removes every .map file from dist before Cloudflare Pages deploys it.
#
# Inject rewrites the bytes of every JS file, and /assets/* is cached as immutable, so a file name
# has to describe the final bytes. The work therefore happens on a copy of dist:
#   1. inject chunk ids into the copy, outside the git checkout so no release id is embedded
#      (a release id differs per release and would change every chunk's bytes every time);
#   2. rename each injected chunk from the hash of its final content and rewrite every reference
#      (scripts/stabilize-posthog-chunk-names.mjs), so unchanged chunks such as react-vendor keep
#      their URL from one release to the next;
#   3. swap the copy in for dist, then upload the maps from the copy.
# Any failure before the swap leaves dist exactly as Vite built it.
#
# Non-blocking by design: an outage or misconfiguration in PostHog must never block a production
# Pages rollout or rollback. Cleanup always runs on EXIT/INT/TERM so .map files can never leak.

dist_dir=${1:-}
if [ -z "$dist_dir" ] || [ ! -d "$dist_dir" ]; then
  echo "Usage: $0 <dist-dir>" >&2
  exit 1
fi

script_dir=$(cd "$(dirname "$0")" && pwd)
dist_dir=${dist_dir%/}
work_dir=""
stage_dir=""
prev_dir=""
cleanup() {
  find "$dist_dir" -type f -name '*.map' -delete 2>/dev/null || true
  for dir in "$work_dir" "$stage_dir" "$prev_dir"; do
    if [ -n "$dir" ] && [ -d "$dir" ]; then
      rm -rf "$dir" 2>/dev/null || true
    fi
  done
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

assets_dir="$dist_dir/assets"
if [ ! -d "$assets_dir" ]; then
  echo "PostHog sourcemap upload skipped: $assets_dir does not exist."
  exit 0
fi

if ! find "$assets_dir" -type f -name '*.map' | grep -q .; then
  echo "PostHog sourcemap upload skipped: no .map files found in $assets_dir."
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

# Work on a copy next to dist (same filesystem, so the final swap is a rename).
if ! stage_dir=$(mktemp -d "$dist_dir.posthog-stage.XXXXXX" 2>/dev/null) ||
   ! cp -R "$dist_dir"/. "$stage_dir"/; then
  echo "::warning::Failed to stage a copy of $dist_dir; continuing deploy without sourcemaps."
  exit 0
fi
stage_dir=$(cd "$stage_dir" && pwd)
stage_assets="$stage_dir/assets"

# Run from the temp dir: inside the git checkout the CLI resolves a release from git and embeds its
# id in every chunk, which would change every file on every release. Chunk ids alone are derived
# from the chunk's own content, so they are the same for an unchanged chunk in every build.
echo "Injecting PostHog chunk IDs in $stage_assets..."
if ! (cd "$work_dir" && run_posthog_cli sourcemap inject --directory "$stage_assets"); then
  echo "::warning::posthog-cli sourcemap inject failed; continuing deploy without sourcemaps."
  exit 0
fi

echo "Naming injected chunks by their final content..."
if ! node "$script_dir/stabilize-posthog-chunk-names.mjs" "$stage_dir"; then
  echo "::warning::Renaming injected chunks failed; continuing deploy without sourcemaps."
  exit 0
fi

# From here the copy is the bundle to ship. Upload first (it deletes the maps it uploaded), then
# make sure no map is left in the copy even if the upload failed.
echo "Uploading PostHog sourcemaps from $stage_assets (project $project_id)..."
uploaded=1
if ! run_posthog_cli sourcemap upload --directory "$stage_assets" --delete-after; then
  echo "::warning::posthog-cli sourcemap upload failed; continuing deploy without sourcemaps."
  uploaded=0
fi
find "$stage_dir" -type f -name '*.map' -delete

prev_dir="$dist_dir.posthog-prev.$$"
if ! mv "$dist_dir" "$prev_dir"; then
  echo "::warning::Could not swap in the renamed bundle; continuing deploy with the original bundle."
  exit 0
fi
if ! mv "$stage_dir" "$dist_dir"; then
  mv "$prev_dir" "$dist_dir"
  echo "::warning::Could not swap in the renamed bundle; continuing deploy with the original bundle."
  exit 0
fi
stage_dir=""

if [ "$uploaded" = 1 ]; then
  echo "✓ Uploaded PostHog sourcemaps and removed local .map files."
fi
