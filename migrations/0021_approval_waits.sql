-- Approve 待ち（Issue #122）。PR の頭の commit で CI と Pullfrog の合否が通り、係が PR を Ready にした後、人の Approve を待つ間。
-- 番は外の番のまま（期限で人の番にしない）。入るたびに 1 行を作り、出たら同じ行に出た時刻を書く（待ち時間を SQL で出す。
-- queries/approval-waits.sql）。指揮が入りごとに付けた ID を、24 時間動かないときの DM の知らせ（slack_notices の reason が approval）にも使う。
-- 新しい表なので、今ある行には触らない。
CREATE TABLE approval_waits (
  id TEXT PRIMARY KEY,               -- 入りごとの ID（指揮が付ける）
  issue INTEGER NOT NULL,
  pr INTEGER,                        -- Ready にした PR の番号（分からなければ NULL）
  sha TEXT,                          -- 両方が通った PR の頭の commit
  from_turn TEXT NOT NULL,           -- 入る前の番（outside: 外の番で両方が通った・human: 期限切れで係が人の番にした後に、両方が通って戻した）
  entered_reason TEXT NOT NULL,      -- 入った出来事（ci-passed・review-passed）
  entered_at INTEGER NOT NULL,       -- 入った出来事の時刻（UNIX 時刻のミリ秒）
  left_at INTEGER,                   -- 出た出来事の時刻（まだ待っていれば NULL）
  left_reason TEXT,                  -- 出た出来事（merged・ci-failed・review-changes・ready-failed・pr-closed・closed・check-halted など）
  left_turn TEXT                     -- 出た先の番（done・ai・human など）
);

CREATE INDEX approval_waits_issue ON approval_waits (issue, entered_at);
