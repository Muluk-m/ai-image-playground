ALTER TABLE "generation_records" ADD COLUMN IF NOT EXISTS "favorited_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "favorites_synced_at" timestamp with time zone;
