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

-- 3. 指揮のすることに、ready（draft の PR を Ready for Review にする）を足し、その PR の番号と commit を残す。
-- SQLite は CHECK を変えられないので、表を作り直す。今ある行は、そのまま写す（列・値・索引は前と同じ。pr・sha は NULL）。
CREATE TABLE director_actions_next (
  id TEXT PRIMARY KEY,
  issue INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('fire', 'label', 'ready')), -- fire: Routine の起動を頼む・label: ラベルを写す・ready: PR を Ready にする
  run INTEGER,                       -- fire の回の番号
  job TEXT,                          -- fire の仕事（implement・refine・fix・rereview）
  label_add TEXT,                    -- label で付けるラベル（JSON の配列）
  label_remove TEXT,                 -- label で外すラベル（JSON の配列）
  shadow INTEGER NOT NULL CHECK (shadow IN (0, 1)), -- 1: 影（送っていない）・0: 送る口に渡した
  reason TEXT NOT NULL,              -- turn_transitions の reason と同じ
  delivery_id TEXT,                  -- 元の配送の ID（関門・期限切れは NULL）
  at INTEGER NOT NULL,               -- 決めた時刻
  processed_at INTEGER,              -- 指揮が処理した時刻（0003_reconcile.sql で足した列）
  pr INTEGER,                        -- ready の PR の番号
  sha TEXT                           -- ready の PR の頭の commit（CI と Pullfrog の合否が通ったもの）
);

INSERT INTO director_actions_next
  (id, issue, type, run, job, label_add, label_remove, shadow, reason, delivery_id, at, processed_at)
SELECT id, issue, type, run, job, label_add, label_remove, shadow, reason, delivery_id, at, processed_at
FROM director_actions;

DROP TABLE director_actions;

ALTER TABLE director_actions_next RENAME TO director_actions;

CREATE INDEX director_actions_issue ON director_actions (issue, at);
