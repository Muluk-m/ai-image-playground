-- 回滚 0115_network_reachability.sql：删除每日网络可达性检查的两张表（只含检查记录与设置，不涉及业务数据）。

DROP TABLE IF EXISTS "network_reachability_checks";
DROP TABLE IF EXISTS "network_reachability_settings";
