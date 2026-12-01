-- 回滚 0114_canvas_projects_owner_active_updated_index.sql：删除 canvas_projects 按用户未删除项目最近更新索引。
DROP INDEX IF EXISTS "public"."idx_canvas_projects_owner_active_updated";
