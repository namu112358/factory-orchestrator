-- 管理画面から、1 日に自動で始める数の上限（台帳の settings の AUTO_START_PER_DAY）を変えた記録（docs/design/director.md の「自動のリファインメント」）。
-- 配る順: どちらが先でもよい。表が無い間、本体の Worker は `POST /starts` を 503 で断る（毎時の突き合わせは止まらない）。
CREATE TABLE IF NOT EXISTS auto_start_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository TEXT NOT NULL,
  from_value INTEGER,  -- NULL は、1 以上の整数の上限が無かった
  to_value INTEGER NOT NULL,
  changed_by TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS auto_start_changes_repository ON auto_start_changes (repository, id);
