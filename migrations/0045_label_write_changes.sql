-- 管理画面から、見立てのラベルを GitHub に付けるか（台帳の settings の ISSUE_LABEL_WRITE）を切り替える
-- （docs/design/console.md の「ラベルを付けるかを切り替える」）。
-- 配る順: どちらが先でもよい。表が無い間、管理画面はこの切り替えだけを断る。

-- だれが、いつ、どのリポジトリを切り替えたか
CREATE TABLE IF NOT EXISTS label_write_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository TEXT NOT NULL,
  from_write INTEGER CHECK (from_write IN (0, 1)),  -- NULL は、台帳に設定が無かった
  to_write INTEGER NOT NULL CHECK (to_write IN (0, 1)),
  changed_by TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS label_write_changes_repository ON label_write_changes (repository, id);
