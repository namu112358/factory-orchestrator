-- マージした PR の、その後（戻された・直しを生んだ）。危険度・手間ごとの割合を出し、自動の範囲（flow.json の scope）を広げてよいかを
-- 数字で決めるために残す（queries/pull-outcomes.sql）。Issue #901。
-- PR・Issue の本文から取り出した番号だけを残す（本文は残さない）。この記録を始める前の分は、D1 からは作れない。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る。
CREATE TABLE pull_outcomes (
  repository TEXT NOT NULL,
  pr INTEGER NOT NULL,               -- マージされていた、元の PR
  kind TEXT NOT NULL CHECK (kind IN ('reverted', 'caused-fix')),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('pull', 'issue')),
  source INTEGER NOT NULL,           -- 元の PR を指した PR・Issue の番号
  at INTEGER NOT NULL,               -- 指した PR・Issue が作られた時刻（困りごとが見つかった時刻の近い値）
  received_at INTEGER NOT NULL,
  PRIMARY KEY (repository, pr, kind, source_kind, source)
);
