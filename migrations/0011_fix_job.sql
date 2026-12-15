-- 直す仕事（Issue #51）。
--
-- 1. /done の終わり方に fixed（指摘と落ちた検査を直してブランチを更新した）を足す。
-- SQLite は CHECK を変えられないので、表を作り直す。今ある行は、そのまま写す（列・値・索引は前と同じ。0010_refine_job.sql と同じ形）。
CREATE TABLE routine_dones_next (
  id TEXT PRIMARY KEY,
  issue INTEGER NOT NULL,
  run INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('pr-created', 'refined', 'fixed', 'blocked', 'failed')),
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

-- 2. GitHub の出来事に、指揮の書き込みによるものか（送り手が設定の GITHUB_WRITE_LOGIN）を残す。
-- 1: 指揮が写したラベルの出来事など・0: ほか（設定が空のときも 0）。今ある行は NULL のまま（見分けていない）。
-- queries/ready-to-launch.sql は、指揮が写した status:ready を着手の合図に数えない。
ALTER TABLE github_events ADD COLUMN own INTEGER CHECK (own IN (0, 1));
