-- 管理画面から、Trunk 向けの機能（台帳の settings の TRUNK_*）と、マージの列に Trunk を使うか（MERGE_QUEUE_CHECK）を入・切する
-- （docs/design/console.md の「Trunk 向けの機能を入・切する」）。
-- 配る順: どちらが先でもよい。表が無い間、管理画面はこの切り替えだけを断る。

-- だれが、いつ、どのリポジトリの、どの機能を入・切したか
CREATE TABLE IF NOT EXISTS trunk_feature_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository TEXT NOT NULL,
  feature TEXT NOT NULL,       -- src/console/core/trunk.ts の TRUNK_SETTINGS
  from_on INTEGER CHECK (from_on IN (0, 1)),  -- NULL は、台帳に設定が無かった
  to_on INTEGER NOT NULL CHECK (to_on IN (0, 1)),
  changed_by TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS trunk_feature_changes_repository ON trunk_feature_changes (repository, id);
