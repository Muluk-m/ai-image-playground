-- 将 Nano Banana 3（gemini-nano-banana-3）基准单价从初始 100 积分上调至 130 积分/张
-- （覆盖输入 token 3x 单价带来的多参考图编图成本，1K=130、2K=195）。
-- 仅在仍为初始值 100 时更新，避免覆盖运营在后台手工调过的价格。
INSERT INTO "billing_model_prices" ("model", "credits_per_image", "unit", "active", "updated_at") VALUES
  ('gemini-nano-banana-3', 130, 'image', true, NOW())
ON CONFLICT ("model") DO UPDATE
  SET "credits_per_image" = EXCLUDED."credits_per_image",
      "updated_at" = NOW()
  WHERE "billing_model_prices"."credits_per_image" = 100;
