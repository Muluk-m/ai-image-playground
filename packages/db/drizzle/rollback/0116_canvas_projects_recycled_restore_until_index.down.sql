-- 回滚 0116_canvas_projects_recycled_restore_until_index.sql：删除 canvas_projects 回收站到期扫描部分索引。
DROP INDEX IF EXISTS "public"."idx_canvas_projects_recycled_restore_until";
