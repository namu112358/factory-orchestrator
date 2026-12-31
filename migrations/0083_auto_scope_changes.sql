-- 全リポジトリに共通の設定「自動で進める範囲」（docs/design/director.md の「大きい Issue の分割」）。いちばん新しい行が今の値で、
-- 行は足すだけにし、だれがいつ変えたかの記録を兼ねる。
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker を配る（逆にすると、issue_splits に無い列を読み、分割が止まる）。
CREATE TABLE IF NOT EXISTS auto_scope_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stage TEXT NOT NULL,         -- 'standard'・'wide'。知らない値は standard と読むので、CHECK は付けない（段階を足すたびに表を作り直さない）
  per_day INTEGER,             -- 1 つのリポジトリで 1 日に自動で拾う数の上限。'wide' では 1 以上が要る（無ければ standard と読む）
  changed_by TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);

-- 承認を待たずに分ける案（approved_by が '(auto)'）の理由。'scope' は危険度と手間が自動の範囲、'wide' は設定が「広い」。
-- NULL は、人が認めるのを待つ案か、この列より前の案（自動なら、どれも 'scope' と同じ）
ALTER TABLE issue_splits ADD COLUMN auto_reason TEXT;
