-- Admin-published news and daily plan quotas.
CREATE TABLE IF NOT EXISTS kavosh_admin_news (
  id BIGSERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  image_data BYTEA,
  image_mime TEXT,
  author TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kavosh_admin_news_created_idx ON kavosh_admin_news(created_at DESC);

INSERT INTO kavosh_plan_catalog(plan_id,name,price,currency,quotas,sort_order) VALUES
 ('free','رایگان',0,'IRR','{"chat":30,"image":2,"video_edit":5,"file":5}',0),
 ('premium','پریمیوم',250000,'IRR','{"chat":50,"image":10,"video_edit":10,"file":50}',1),
 ('pro','پرو',500000,'IRR','{"chat":100,"image":15,"video_edit":15,"file":100}',2),
 ('pro_premium','پرو پریمیوم',750000,'IRR','{"chat":150,"image":20,"video_edit":20,"file":150}',3),
 ('pro_max','پرو مکس',1000000,'IRR','{"chat":200,"image":25,"video_edit":25,"file":200}',4),
 ('advanced','پیشرفته',1250000,'IRR','{"chat":250,"image":30,"video_edit":30,"file":250}',5),
 ('professional','حرفه‌ای',1500000,'IRR','{"chat":300,"image":35,"video_edit":35,"file":300}',6),
 ('ultra','اولترا',1750000,'IRR','{"chat":350,"image":40,"video_edit":40,"file":350}',7)
ON CONFLICT(plan_id) DO UPDATE SET
 name=EXCLUDED.name,quotas=EXCLUDED.quotas,sort_order=EXCLUDED.sort_order,updated_at=NOW();
