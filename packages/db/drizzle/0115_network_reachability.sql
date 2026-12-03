-- 每日网络可达性检查（国内三家运营商访问站点与观察中的 IPv6 地址）的运行记录与设置。
-- 只新增两张空表，不改动已有表，新旧版本代码滚发期间互不影响；后台只读账号经默认权限获得 SELECT。
-- 回滚见 drizzle/rollback/0115_network_reachability.down.sql。

CREATE TABLE IF NOT EXISTS "network_reachability_checks" (
  "id" text PRIMARY KEY NOT NULL,
  "trigger" text NOT NULL,
  "schedule_slot" text,
  "status" text NOT NULL,
  "started_at" timestamp with time zone NOT NULL,
  "finished_at" timestamp with time zone,
  "operator_id" text,
  "error" text,
  "results" jsonb,
  "alerts" jsonb,
  "alert_delivery" text,
  "alert_state" jsonb,
  CONSTRAINT "network_reachability_checks_trigger_check" CHECK ("trigger" IN ('schedule', 'manual')),
  CONSTRAINT "network_reachability_checks_status_check" CHECK ("status" IN ('running', 'completed', 'failed')),
  CONSTRAINT "network_reachability_checks_delivery_check" CHECK ("alert_delivery" IS NULL OR "alert_delivery" IN ('sent', 'failed', 'none'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_network_reachability_checks_started" ON "network_reachability_checks" USING btree ("started_at" DESC);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_network_reachability_checks_running" ON "network_reachability_checks" USING btree ("status") WHERE "status" = 'running';
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_network_reachability_checks_slot" ON "network_reachability_checks" USING btree ("schedule_slot") WHERE "schedule_slot" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "network_reachability_settings" (
  "id" integer PRIMARY KEY NOT NULL,
  "enabled" boolean DEFAULT false NOT NULL,
  "ipv6_addresses" jsonb NOT NULL,
  "ipv6_host" text,
  "operator_id" text NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "network_reachability_settings_singleton" CHECK ("id" = 1)
);
