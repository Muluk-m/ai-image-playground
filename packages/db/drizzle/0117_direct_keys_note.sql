ALTER TABLE "gpt_direct_admin_keys" ADD COLUMN IF NOT EXISTS "note" text NOT NULL DEFAULT '';
ALTER TABLE "gemini_direct_admin_keys" ADD COLUMN IF NOT EXISTS "note" text NOT NULL DEFAULT '';
