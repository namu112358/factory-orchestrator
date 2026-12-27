-- 管理画面から、Merge Mode（台帳の settings の MERGE_MODE。hitl は慎重型・hotl は自律型）を選ぶ
-- （docs/design/console.md の「Merge Mode を選ぶ」）。
-- 配る順: どちらが先でもよい。表が無い間、管理画面はこの切り替えだけを断る。

-- だれが、いつ、どのリポジトリを切り替えたか
CREATE TABLE IF NOT EXISTS merge_mode_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository TEXT NOT NULL,
  from_mode TEXT CHECK (from_mode IN ('hitl', 'hotl')),  -- NULL は、台帳に設定が無かった
  to_mode TEXT NOT NULL CHECK (to_mode IN ('hitl', 'hotl')),
  changed_by TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS merge_mode_changes_repository ON merge_mode_changes (repository, id);
