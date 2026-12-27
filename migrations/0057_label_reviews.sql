-- リファインメントの後の 2 つめの見立て（docs/design/worker.md の「リファインメントの後の 2 つめの見立て」）。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る。
CREATE TABLE IF NOT EXISTS label_reviews (
  repository TEXT NOT NULL,
  issue INTEGER NOT NULL,
  run INTEGER NOT NULL,              -- リファインメントの回
  result TEXT NOT NULL,              -- src/dispatch/core/second-opinion.ts の OpinionResult
  refined TEXT NOT NULL,             -- リファインメントの回の見立て（ラベルをコンマでつなぐ）
  opinion TEXT NOT NULL DEFAULT '',  -- 2 つめの見立て。取れなければ空
  adopted TEXT NOT NULL,             -- 確定に使ったほう
  model TEXT,
  calls INTEGER NOT NULL DEFAULT 0,  -- Claude API を呼んだ回数。1 日の上限はこの合計で数える
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (repository, issue, run)
);

CREATE INDEX IF NOT EXISTS label_reviews_updated ON label_reviews (repository, updated_at);
