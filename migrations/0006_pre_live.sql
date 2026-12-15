-- live の前の直し（Issue #13）。
--
-- 1. /fire の試みを、呼ぶ前に「結果が分からない」（result が NULL）で書けるようにする。
-- 指揮は /fire を呼ぶ前に行を書き、結果を受けたら同じ id の行に結果を書く。結果を渡す前に受け手が落ちた試みは NULL のまま残る。
--
-- SQLite は CHECK を変えられないので、表を作り直す。今ある行は、そのまま写す（列・値・索引は前と同じ）。
CREATE TABLE routine_fire_attempts_next (
  id TEXT PRIMARY KEY,
  issue INTEGER NOT NULL,
  run INTEGER NOT NULL,              -- 回の番号
  job TEXT NOT NULL,                 -- implement・rereview
  result TEXT CHECK (result IS NULL OR result IN ('fired', 'rate-limited', 'error', 'fatal', 'dropped-shadow')),
                                     -- NULL: 結果が分からない（/fire を呼ぶ前に書いた行に、結果が届いていない）
                                     -- fired: 起動した・rate-limited: 429・error: 5xx・408・通信の失敗（やり直す）・fatal: やり直しても無駄な応答・設定の欠け
                                     -- dropped-shadow: 影へ戻した後に届いた依頼を、呼ばずに捨てた（http_status は NULL）
  http_status INTEGER,               -- 応答の状態（通信の失敗・設定の欠け・結果が分からないときは NULL）
  retry_after_seconds INTEGER,       -- 429 のときに待った秒数（Retry-After を読んだもの）
  session_id TEXT,                   -- 起動したときに返ってきたセッションの ID
  called_at INTEGER NOT NULL         -- /fire を呼んだ時刻（呼ぶ前に書いた行は、指揮が始めてよいと決めた時刻）
);

INSERT INTO routine_fire_attempts_next
  (id, issue, run, job, result, http_status, retry_after_seconds, session_id, called_at)
SELECT id, issue, run, job, result, http_status, retry_after_seconds, session_id, called_at
FROM routine_fire_attempts;

DROP TABLE routine_fire_attempts;

ALTER TABLE routine_fire_attempts_next RENAME TO routine_fire_attempts;

CREATE INDEX routine_fire_attempts_issue ON routine_fire_attempts (issue, run, called_at);

-- /claim を呼んだセッションが名乗った ID（任意）。OpenTelemetry の記録（otel_events.session_id）を、Issue と回に結ぶのに使う。
-- 今ある行は NULL のまま（名乗っていない）。
ALTER TABLE routine_claims ADD COLUMN session_id TEXT;
