-- Google Nano Banana 3（Vertex AI 直连）。官方 1K 单价 $0.0336 与 Nano Banana 2.1 同档，
-- 基准单价按 100 积分/张登记（2K 沿用 1.5x 档位倍率）；运营之后在后台调，已有的价格与启用状态一律不动。
INSERT INTO "billing_model_prices" ("model", "credits_per_image", "unit", "active", "updated_at") VALUES
  ('gemini-nano-banana-3', 100, 'image', true, NOW())
ON CONFLICT ("model") DO NOTHING;
