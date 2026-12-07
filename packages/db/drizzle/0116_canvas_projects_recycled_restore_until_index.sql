-- 为 canvas_projects 补建回收站到期扫描部分索引，支撑 purgeExpiredRecycledProjects 按 (restore_until, id) 轮转扫描。
-- 既有线上库由 packages/db/src/migrate.ts 在事务外用 CREATE INDEX CONCURRENTLY 预建，避免对热表加 SHARE 锁；
-- 这里检查 pg_index.indisvalid 后跳过，同时保持空库迁移自洽。
-- 回滚见 drizzle/rollback/0116_canvas_projects_recycled_restore_until_index.down.sql。
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_index i ON i.indexrelid = c.oid
    WHERE n.nspname = 'public'
      AND c.relname = 'idx_canvas_projects_recycled_restore_until'
      AND i.indisvalid
  ) THEN
    CREATE INDEX "idx_canvas_projects_recycled_restore_until"
      ON "public"."canvas_projects" USING btree ("restore_until", "id")
      WHERE "deleted_at" IS NOT NULL AND "restore_until" IS NOT NULL;
  END IF;
END $$;
