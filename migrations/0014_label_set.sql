-- ラベルを本番の組にそろえる（Issue #66）。
--
-- /done の終わり方に refined-interactive（Issue を整え終え、人と対話するセッションで進める。係は implement:interactive を写し、起動しない）を足す。
-- refined は「整え終え、AI の実装を勧める」（係は status:ready と implement:auto を写す）として読む。
-- SQLite は CHECK を変えられないので、表を作り直す。今ある行は、そのまま写す（列・値・索引は前と同じ。0011_fix_job.sql と同じ形）。
CREATE TABLE routine_dones_next (
  id TEXT PRIMARY KEY,
  issue INTEGER NOT NULL,
  run INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('pr-created', 'refined', 'refined-interactive', 'fixed', 'blocked', 'failed')),
  result TEXT NOT NULL CHECK (result IN ('accepted', 'duplicate', 'stale', 'conflict', 'mismatch')),
                                     -- accepted: 受けた・duplicate: 同じ終わり方の 2 回め・stale: 回が古い・conflict: 前と違う終わり方
                                     -- mismatch: 終わり方が、回を取ったときの仕事に合わない（例: 整えの回の pr-created）
  received_at INTEGER NOT NULL       -- /done が届いた時刻
);

INSERT INTO routine_dones_next (id, issue, run, outcome, result, received_at)
SELECT id, issue, run, outcome, result, received_at
FROM routine_dones;

DROP TABLE routine_dones;

ALTER TABLE routine_dones_next RENAME TO routine_dones;

CREATE INDEX routine_dones_issue ON routine_dones (issue, run, received_at);
