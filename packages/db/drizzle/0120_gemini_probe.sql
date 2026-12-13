CREATE SEQUENCE IF NOT EXISTS gemini_probe_seq;
--> statement-breakpoint
ALTER TABLE model_availability ADD COLUMN IF NOT EXISTS gemini_probe bigint NOT NULL DEFAULT 0;
