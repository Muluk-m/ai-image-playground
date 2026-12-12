ALTER TABLE "model_availability" ADD COLUMN IF NOT EXISTS "gemini_pool_exhausted" boolean NOT NULL DEFAULT false;
