-- Add a dedicated monthly audio transcription allowance to existing plans.
UPDATE kavosh_plan_catalog SET quotas = quotas || CASE plan_id
  WHEN 'free' THEN '{"audio":3}'::jsonb
  WHEN 'premium' THEN '{"audio":30}'::jsonb
  WHEN 'pro' THEN '{"audio":150}'::jsonb
  ELSE '{"audio":0}'::jsonb END,
  updated_at=NOW()
WHERE plan_id IN ('free','premium','pro');
