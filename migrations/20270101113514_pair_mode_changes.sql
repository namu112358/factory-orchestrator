-- 全リポジトリに共通の設定「2 体で実装する」（docs/design/routines.md の「2 体で実装する設定」）。いちばん新しい行が今の値で、
-- 行は足すだけにし、だれがいつ変えたかの記録を兼ねる。
-- 配る順: どちらが先でもよい。表が無い間、本体の Worker は切と読む。
CREATE TABLE IF NOT EXISTS pair_mode_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,          -- 'on'・'off'。知らない値は off と読むので、CHECK は付けない（値を足すたびに表を作り直さない）
  changed_by TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);
