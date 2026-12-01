-- 为 canvas_projects 补建按用户未删除项目最近更新倒序的部分索引，支撑放宽每人项目数上限后的列表翻页与配额计数。
-- 既有线上库由 packages/db/src/migrate.ts 在事务外用 CREATE INDEX CONCURRENTLY 预建，避免对热表加 SHARE 锁；
-- 这里检查 pg_index.indisvalid 后跳过，同时保持空库迁移自洽。
-- 回滚见 drizzle/rollback/0114_canvas_projects_owner_active_updated_index.down.sql。
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_index i ON i.indexrelid = c.oid
    WHERE n.nspname = 'public'
      AND c.relname = 'idx_canvas_projects_owner_active_updated'
      AND i.indisvalid
  ) THEN
    CREATE INDEX "idx_canvas_projects_owner_active_updated"
      ON "public"."canvas_projects" USING btree ("user_id", "updated_at" DESC, "id" DESC)
      WHERE "deleted_at" IS NULL;
  END IF;
END $$;
