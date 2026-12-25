-- Allow the Eitaa reviewer coupon to grant the paid plan selected by the reviewer.
-- The selected plan is always resolved against the active server-side catalog.
BEGIN;

ALTER TABLE kavosh_review_coupons ALTER COLUMN plan_id DROP NOT NULL;
UPDATE kavosh_review_coupons
   SET plan_id = NULL
 WHERE code = 'KAVOSH-ETAA-REVIEW-100';

INSERT INTO kavosh_plan_catalog(plan_id,name,price,currency,quotas,sort_order)
VALUES
 ('pro_premium','پرو پریمیوم',750000,'IRR','{"chat":4500,"image":600,"file":100}',3),
 ('pro_max','پرو مکس',1000000,'IRR','{"chat":6000,"image":750,"file":125}',4),
 ('advanced','پیشرفته',1250000,'IRR','{"chat":7500,"image":900,"file":150}',5),
 ('professional','حرفه‌ای',1500000,'IRR','{"chat":9000,"image":1050,"file":175}',6),
 ('ultra','اولترا',1750000,'IRR','{"chat":10500,"image":1200,"file":200}',7)
ON CONFLICT (plan_id) DO UPDATE SET
  name=EXCLUDED.name,
  price=EXCLUDED.price,
  currency=EXCLUDED.currency,
  quotas=EXCLUDED.quotas,
  sort_order=EXCLUDED.sort_order,
  active=TRUE,
  updated_at=NOW();

COMMIT;
