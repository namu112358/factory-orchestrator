-- 管理画面から、手元の検査の記録の扱い（台帳の settings の LOCAL_CI_MODE）を選ぶ（docs/design/console.md の「手元の検査（Local CI）を選ぶ」）。
-- モードの列に CHECK を付けない。値を足すたびに、表の作り直しが要るため（on を足すことが決まっている。Issue #2011）。
-- 配る順: どちらが先でもよい。表が無い間、管理画面はこの切り替えだけを断る。

-- だれが、いつ、どのリポジトリを、何から何へ切り替えたか
CREATE TABLE IF NOT EXISTS local_ci_mode_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository TEXT NOT NULL,
  from_mode TEXT,  -- NULL は、設定が無いか、知らない値だった
  to_mode TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS local_ci_mode_changes_repository ON local_ci_mode_changes (repository, id);
