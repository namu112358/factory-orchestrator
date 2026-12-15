-- Routine の起動・着手・終わり（P3）。routine_fires は、指揮が起動の依頼を終わりの形（起動した・あきらめた）にしたときに 1 行を書く。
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

-- /fire を 1 回呼ぶたびに 1 行（429・失敗のやり直しも 1 回ずつ）。重複として呼ばずに捨てた依頼は残らない。影なので捨てた依頼は dropped-shadow で残す
CREATE TABLE routine_fire_attempts (
  id TEXT PRIMARY KEY,
  issue INTEGER NOT NULL,
  run INTEGER NOT NULL,              -- 回の番号
  job TEXT NOT NULL,                 -- implement・rereview
  result TEXT NOT NULL CHECK (result IN ('fired', 'rate-limited', 'error', 'fatal', 'dropped-shadow')),
                                     -- fired: 起動した・rate-limited: 429・error: 5xx・408・通信の失敗（やり直す）・fatal: やり直しても無駄な応答・設定の欠け
                                     -- dropped-shadow: 影へ戻した後に届いた依頼を、呼ばずに捨てた（http_status は NULL）
  http_status INTEGER,               -- 応答の状態（通信の失敗・設定の欠けは NULL）
  retry_after_seconds INTEGER,       -- 429 のときに待った秒数（Retry-After を読んだもの）
  session_id TEXT,                   -- 起動したときに返ってきたセッションの ID
  called_at INTEGER NOT NULL         -- /fire を呼んだ時刻
);

CREATE INDEX routine_fire_attempts_issue ON routine_fire_attempts (issue, run, called_at);

-- 鍵が合って本文の形も合った /claim を受けるたびに 1 行（取れなかった 2 つめのセッションの呼び出しも残す）
CREATE TABLE routine_claims (
  id TEXT PRIMARY KEY,
  issue INTEGER NOT NULL,
  run INTEGER NOT NULL,              -- 呼び出しが名乗った回の番号
  job TEXT,                          -- 取れたときの仕事（取れなければ NULL）
  claimed INTEGER NOT NULL CHECK (claimed IN (0, 1)), -- 1: 取れた・0: 取れなかった（何もせずに終える）
  received_at INTEGER NOT NULL       -- /claim が届いた時刻
);

CREATE INDEX routine_claims_issue ON routine_claims (issue, run, received_at);

-- 合言葉が合った /done を受けるたびに 1 行（合言葉が合わない呼び出しは残さない）
CREATE TABLE routine_dones (
  id TEXT PRIMARY KEY,
  issue INTEGER NOT NULL,
  run INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('pr-created', 'blocked', 'failed')),
  result TEXT NOT NULL CHECK (result IN ('accepted', 'duplicate', 'stale', 'conflict')),
                                     -- accepted: 受けた・duplicate: 同じ終わり方の 2 回め・stale: 回が古い・conflict: 前と違う終わり方
  received_at INTEGER NOT NULL       -- /done が届いた時刻
);

CREATE INDEX routine_dones_issue ON routine_dones (issue, run, received_at);
