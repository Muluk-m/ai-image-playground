# First successful setup

After `auth status` is ready and `capabilities` succeeds, briefly tell the user the
connection is ready. List all models returned by this account's current
`capabilities`: show their labels and mark `default_model`, and if `video_models` is
non-empty also list available video models and mark `default_video_model`. Use IDs when labels
are missing or ambiguous. For each image model, mention what it can output beyond regular
images, from its `output_formats` (for example "can also make animated GIFs and SVG
vectors directly"). Do not hard-code a model catalog, invent strengths that the
response does not show, or include prices unless asked. Reuse the `capabilities`
response when you already fetched it; if initial onboarding ran `muvloom setup`
(whose summary omits `video_models`), run `muvloom capabilities` once so video models
are listed accurately.

Show the invocation appropriate to the host where the Skill was installed:

| Host | How to invoke | Example request |
| --- | --- | --- |
| Codex desktop | Type `/` or `/skills` and select the Muvloom Skill if listed; `$muvloom` is an explicit invocation | `$muvloom 用这张商品照片制作一套电商图` |
| Codex CLI / IDE | Run `/skills` and select Muvloom, or type `$muvloom` | `$muvloom 用指定的可用模型生成一张小猫表情包` |
| Claude Code | Type `/muv` (the registered skill is `/muvloom`, which matches that prefix) | `/muvloom 用这张商品照片制作一套电商图` |
| WorkBuddy | In a new task, type `/muv` and select `muvloom` / 幕芽 | `/muv 用这张商品照片制作一套电商图` |
| 豆包工作 | In a new work task, type `/muv`, or `/` / `@` and search for muv, 幕芽 or muvloom | `/muv 用这张商品照片制作一套电商图` |
| Any host, when a model lists `gif` | Ask for an animation by name | `用幕芽做一个小猫挥手的 GIF 动图` |
| Any host, when `video_models` is non-empty | Ask for a video clip by name | `用幕芽生成一段小猫挥手的短视频` |
| Other hosts | Type `/muv` (or the host's equivalent slash) to find 幕芽; natural language also works | `用幕芽生成一张小猫表情包` |

Also explain that natural-language requests using 幕芽, muya or muvloom can select
the Skill automatically in supported hosts. A user may name any available model by id or by label
(for example `gpt-image-2.5-flare` or `GPT Image 2.5 Flare`); omit the model to use the displayed default. When an explicit
invocation is not visible yet, refresh the host's skill list or reopen the
session; natural-language requests remain usable. Do not invent a slash alias
that the host has not registered.

If setup was part of an image or video request, give this brief introduction and continue
that request (1–3 images or a single video generate directly; 4+ image e-commerce sets present a
shot plan and zero-cost `images validate` credit estimate first, and every result
syncs to **Assets → Works / 资产 → 作品** on the Muvloom web workbench).
Installation-only setup ends here without a sample generation.
