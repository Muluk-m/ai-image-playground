# Commands

`muvloom --help` lists every command; `muvloom <command> --help` lists its flags,
defaults, limits and examples. Read those instead of guessing a flag: they always
match the installed CLI.

## Output

- Text (default): the result as `key: value` lines on stdout, with the field names
  below; nested values are indented, lists of records are tables. A failure prints
  `Error: message (CODE)` on stderr, then any details and a suggested next step.
  Progress lines also go to stderr.
- `--json` (anywhere before a `--`): exactly one JSON line on stdout,
  `{"schema_version":1,"ok":true,"data":…}` or
  `{"schema_version":1,"ok":false,"error":{"code","message","details"}}`. Use it
  when you need every field, for example the full `capabilities` limits.

The exit code is the same in both modes.

| Command | What to read from it |
| --- | --- |
| `setup` | One-step onboarding (`--origin URL`, `--host auto|...`): installs/refreshes the Skill, connects the account (or returns `state: pending` with `--no-wait`), fetches `capabilities` (`default_model`, `models`), and runs `smoke_validate` |
| `auth status` | `state`: ready / unauthenticated / outdated / unreachable / service_mismatch; `api_url` and `api_url_source`; `credential_store` (`file` by default, `keychain` when `MUVLOOM_CREDENTIALS_STORE=keychain`) and `credential_store_issue`; `leftover_temp_files`; account, credits, membership, installed Skill. Also auto-collects an approved pending login and runs 24h silent CLI/Skill updates. `unreachable` is transient: retry, do not start a new login |
| `auth login` | Opens the approval page in the system default browser and waits; prints the link only when no browser can be opened (`MUVLOOM_NO_BROWSER=1` never opens one). For cloud/remote hosts with no browser control, prefer `--no-wait`, paste `verification_uri_complete` for the user, then wait with `--timeout` (once approved, any command auto-collects the login). Run it again after a timeout: it resumes the same sign-in |
| `capabilities` | Each image model's `output_formats`, ratios, sizes, qualities, reference-image limit, base price, and `gif` / `svg` limits; each video model in `video_models` (`durations`, `aspect_ratios`, `resolutions`, `first_frame`, `last_frame`, `max_reference_images`, `credits_per_second`, `price`); account `limits`. Retry transient failures (exit 6) up to three times, waiting 5s then 15s |
| `images validate` / `images create` | A quote, or the submitted `job` with its `job_id`, `idempotency_key`, `wait_timed_out` and `downloads`. `images validate` quotes without spending and is the zero-cost setup smoke |
| `videos validate` / `videos create` | A video quote, or the submitted MP4 video `job` with its `job_id`, `idempotency_key`, `wait_timed_out` and `downloads` (`--duration`, `--aspect-ratio`, `--resolution`, `--first-frame`, `--last-frame`, `--ref`). `videos validate` quotes without spending |
| `jobs get` / `wait` / `list` / `cancel` | Job `status`, `terminal`, `artifacts`, `actual_credits`; a list shows each job's artifact ids in its `artifacts` column, plus `next_cursor` |
| `media …` / `artifacts …` | Uploaded references (`media_id`) and generated results (`artifact_id`); downloads report the saved `path` |
| `update self`, `update skill`, `update check`, `skill status`, `version` | Self-update CLI binary, hot-update installed Skills, daily release check, installed Skills, CLI version |
| `skill install --dir DIR`, `skill show` | Install into any host's skills directory and keep it updated; print the whole Skill for a host that cannot install one |

IDs: `job_id` is a generation task, `artifact_id` a generated image or video, `media_id` an uploaded reference image. They are not interchangeable.
Model `--model` accepts either the id or the label (for example `gpt-image-2.5-flare` or `GPT Image 2.5 Flare`).

`auth logout` signs out, revokes the server connection when it can, and deletes stored credentials; it does not uninstall the CLI. The file credential store is `credentials.json` in `MUVLOOM_CONFIG_DIR` when set, otherwise in the user config directory (`~/Library/Application Support/muvloom` on macOS, `~/.config/muvloom` on Linux, `%APPDATA%\muvloom` on Windows). To uninstall, delete the `muvloom` binary from the install directory and remove any PATH line the installer added.

Capability prices are live backend base-unit prices (multiplier 1), not a final
quote for every resolution, quality, reference-image count, or GIF frame count.
When quoting a specific request (either because the user asked or when building
the pre-generation confirmation card for a 4+ image set per `image-sets.md`), run
`images validate` with the exact flags (including `--ref` and `--frames`/`--frame-size`).
For 1–3 image requests, keep pricing internal unless the user asks.

## Exit codes

| Code | Meaning | What to do |
| --- | --- | --- |
| 0 | Success | Read `data` |
| 2 | Invalid command or request | Fix the flags or ask the user for the missing input |
| 3 | Not signed in / login pending, denied or expired | Run the login flow |
| 4 | Rejected (membership, not found, conflict, model unavailable, file exists, service mismatch, credential store unwritable) or the waited job failed / was canceled | Explain to the user; see errors.md |
| 5 | Credits (insufficient, above `--max-credits`) or the daily quota is used up (`QUOTA_EXCEEDED`, with `reset_at`) | Report insufficient credits, the exceeded user-supplied limit, or when the quota resets; stop |
| 6 | Temporary (network, rate limit, server busy) | Retry later with the same idempotency key |
| 7 | CLI too old | Upgrade with install.md |
| 1 | Unexpected | Report the message |
