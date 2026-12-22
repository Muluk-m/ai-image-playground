ALTER TABLE "generation_records" DROP COLUMN IF EXISTS "favorited_at";
ALTER TABLE "users" DROP COLUMN IF EXISTS "favorites_synced_at";
