-- 管理画面から、支払い先の上限の印（台帳の settings の COSTS_CAPPED）を入・切する（docs/design/console.md の「Merge Mode を選ぶ」）。
-- 配る順: どちらが先でもよい。表が無い間、管理画面はこの切り替えだけを断る。

-- だれが、いつ、どのリポジトリの印を入・切したか
CREATE TABLE IF NOT EXISTS costs_capped_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository TEXT NOT NULL,
  from_on INTEGER CHECK (from_on IN (0, 1)),  -- NULL は、台帳に設定が無かった
  to_on INTEGER NOT NULL CHECK (to_on IN (0, 1)),
  changed_by TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS costs_capped_changes_repository ON costs_capped_changes (repository, id);
