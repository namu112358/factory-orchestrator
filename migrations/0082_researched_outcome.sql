-- /done の記録（routine_dones）の outcome に 'researched' を足す（Issue #2044）。
-- 'researched' は、調査の回が答えを出し終えた終わり方。
--
-- SQLite は CHECK を ALTER で変えられないので、0014_label_set.sql と同じく _next の表を作って移し替える。
-- 0014 の後に足された列（0017_prereview.sql の prereview_*・0025_repository.sql の repository）と、0025 が作り直した
-- 索引（routine_dones_issue）も、元どおりに作る。
-- 行は rowid の順に写す。同じ時刻の行を rowid で並べて読む所があるため（queries/rebuild-runs.sql など）。
--
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る（逆にすると、'researched' を送る版の Worker の書き込みが
--   CHECK で落ちる）。前の版の Worker は 'researched' を書かないので、当てた後も書ける。
-- 当て直し: 落ちた後に流し直せるよう、作り直しの途中の表と索引は IF EXISTS・IF NOT EXISTS で書く。
DROP TABLE IF EXISTS routine_dones_next;
CREATE TABLE routine_dones_next (
  id TEXT PRIMARY KEY,
  issue INTEGER NOT NULL,
  run INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('pr-created', 'refined', 'refined-interactive', 'fixed', 'researched', 'blocked', 'failed')),
  result TEXT NOT NULL CHECK (result IN ('accepted', 'duplicate', 'stale', 'conflict', 'mismatch')),
  received_at INTEGER NOT NULL,
  prereview_rounds INTEGER CHECK (prereview_rounds IS NULL OR prereview_rounds >= 0),
  prereview_rejections INTEGER CHECK (prereview_rejections IS NULL OR prereview_rejections >= 0),
  prereview_result TEXT CHECK (prereview_result IN ('passed', 'skipped', 'gave-up')),
  prereview_blocking INTEGER CHECK (prereview_blocking IS NULL OR prereview_blocking >= 0),
  repository TEXT NOT NULL DEFAULT ''
);

INSERT INTO routine_dones_next
  (id, issue, run, outcome, result, received_at,
   prereview_rounds, prereview_rejections, prereview_result, prereview_blocking, repository)
SELECT id, issue, run, outcome, result, received_at,
       prereview_rounds, prereview_rejections, prereview_result, prereview_blocking, repository
FROM routine_dones
ORDER BY rowid;

DROP TABLE routine_dones;
ALTER TABLE routine_dones_next RENAME TO routine_dones;

CREATE INDEX IF NOT EXISTS routine_dones_issue ON routine_dones (repository, issue, run, received_at);
