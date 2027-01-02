-- 管理画面から、有人セッションに実装させるか（台帳の settings の HANDOVER_MODE）を選ぶ（docs/design/console.md の「ハンドオーバーモードを選ぶ」）。
-- 配る順: どちらが先でもよい。表が無い間、管理画面の API はこの切り替えだけを断る。

-- だれが、いつ、どのリポジトリを、何から何へ切り替えたか
CREATE TABLE IF NOT EXISTS handover_mode_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository TEXT NOT NULL,
  from_mode TEXT,  -- NULL は、設定が無いか、知らない値だった
  to_mode TEXT NOT NULL,  -- CHECK を付けない（値を足すたびに表を作り直さない。API の入口で縛る）
  changed_by TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS handover_mode_changes_repository ON handover_mode_changes (repository, id);
