-- Routine の起動（P3）。指揮が、起動の依頼を終わりの形（起動した・あきらめた）にしたときに 1 行を書く。
-- 時刻は UNIX 時刻のミリ秒。セッションの URL・本文は残さない。
CREATE TABLE routine_fires (
  id TEXT PRIMARY KEY,               -- '<Issue>:<回>:<仕事>'（起動の依頼は、この 3 つで一意）
  issue INTEGER NOT NULL,
  run INTEGER NOT NULL,              -- 回の番号
  job TEXT NOT NULL,                 -- implement・rereview
  status TEXT NOT NULL CHECK (status IN ('fired', 'failed')), -- fired: 起動した・failed: あきらめて人の番にした
  session_id TEXT,                   -- /fire が返したセッションの ID（あきらめたときは NULL）
  failures INTEGER NOT NULL,         -- 5xx・通信の失敗の回数（429 は数えない）
  at INTEGER NOT NULL                -- 終わりの形にした時刻
);

CREATE INDEX routine_fires_issue ON routine_fires (issue, run);
