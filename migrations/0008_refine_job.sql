-- 整える仕事（Issue #50）。
--
-- 1. /done の終わり方に refined（Issue を整え終えた）を、記録の結果に mismatch（終わり方が回の仕事に合わず、受けなかった）を足す。
-- SQLite は CHECK を変えられないので、表を作り直す。今ある行は、そのまま写す（列・値・索引は前と同じ。0006_pre_live.sql と同じ形）。
CREATE TABLE routine_dones_next (
  id TEXT PRIMARY KEY,
  issue INTEGER NOT NULL,
  run INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('pr-created', 'refined', 'blocked', 'failed')),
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

-- 2. 番の移りに、移った後の次の仕事（refine・implement）を残す。今ある行は NULL のまま（implement として読む）。
-- 指揮は、番と回が同じでも次の仕事が替わったとき（整えの待ちで status:ready が付いた）に、移りを 1 行書く。
ALTER TABLE turn_transitions ADD COLUMN work TEXT;
