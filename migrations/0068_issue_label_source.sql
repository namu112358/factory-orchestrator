-- Issue のラベル付けで、どちらが選んだか（docs/design/worker.md の「Issue のラベル付け」）。
-- 配る順: 先にこのマイグレーションを当て、その後で本体と管理画面の Worker を配る。
ALTER TABLE issue_label_runs ADD COLUMN source TEXT;  -- routine・claude。選べていない行と、この列より前の行（どれも Claude API）は NULL
