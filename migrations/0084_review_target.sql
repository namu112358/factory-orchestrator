-- 管理画面から、「レビューする対象」（台帳の settings の MERGE_MODE）を 4 つから選ぶ（docs/design/console.md の「レビューする対象を選ぶ」）。
-- merge_mode_changes は CHECK で前の 2 つの値しか入らないので、書き換えずに残し、新しい表に続きを残す。
-- 配る順: どちらが先でもよい。表が無い間、管理画面はこの切り替えだけを断る。

-- だれが、いつ、どのリポジトリを、何から何へ切り替えたか
CREATE TABLE IF NOT EXISTS review_target_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository TEXT NOT NULL,
  from_value TEXT,  -- 台帳の値そのまま（前の hitl・hotl や、知らない値も入る）。NULL は、読める設定が無かった
  to_value TEXT NOT NULL CHECK (to_value IN ('all', 'behavior', 'high-risk', 'irreversible')),
  changed_by TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS review_target_changes_repository ON review_target_changes (repository, id);
