-- 管理画面から、同時に進める Issue の数（台帳の settings の WIP_LIMIT_*）を変える
-- （docs/design/console.md の「同時に進める数を変える」）。
-- 配る順: どちらが先でもよい。表が無い間、管理画面はこの変更だけを断る。

-- だれが、いつ、どのリポジトリの、どの仕事の数を変えたか
CREATE TABLE IF NOT EXISTS limit_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository TEXT NOT NULL,
  kind TEXT NOT NULL,          -- src/dispatch/core/slot.ts の SlotKind
  from_limit INTEGER,          -- NULL は、台帳に設定が無かった
  to_limit INTEGER NOT NULL,
  changed_by TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS limit_changes_repository ON limit_changes (repository, id);
