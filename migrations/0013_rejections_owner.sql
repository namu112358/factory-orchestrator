-- 断ったリクエストの口に owner（POST /owner。古い回のセッションに降りさせるフックが聞く口）を足す（Issue #65）。
--
-- SQLite は CHECK を変えられないので、表を作り直す（0009_rejections_traces.sql と同じ形）。今ある行は、そのまま写す（列・値・索引は前と同じ）。
CREATE TABLE rejected_requests_next (
  minute INTEGER NOT NULL,           -- 断った時刻を 1 分の始まりに丸めたもの
  port TEXT NOT NULL CHECK (port IN (
    'github', 'signal', 'claim', 'done', 'owner', 'state', 'otlp-logs', 'otlp-metrics', 'otlp-traces', 'other'
  )),                                -- 口（パスを決まった口の名前に丸める。知らないパスは other）
  method TEXT NOT NULL CHECK (method IN (
    'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'OTHER'
  )),                                -- メソッド（知らないものは OTHER）
  status INTEGER NOT NULL,           -- 返した状態（400〜499）
  reason TEXT NOT NULL,              -- 理由の短い語（src/core/rejection.ts）
  key_kind TEXT NOT NULL CHECK (key_kind IN (
    'header', 'bearer', 'authorization-other', 'signature', 'none'
  )),                                -- 鍵の来方（値は残さない）
  count INTEGER NOT NULL,            -- その分に断った回数
  first_at INTEGER NOT NULL,         -- その分の最初に断った時刻
  last_at INTEGER NOT NULL,          -- その分の最後に断った時刻
  PRIMARY KEY (minute, port, method, status, reason, key_kind)
);

INSERT INTO rejected_requests_next
  (minute, port, method, status, reason, key_kind, count, first_at, last_at)
SELECT minute, port, method, status, reason, key_kind, count, first_at, last_at
FROM rejected_requests;

DROP TABLE rejected_requests;

ALTER TABLE rejected_requests_next RENAME TO rejected_requests;

CREATE INDEX rejected_requests_port ON rejected_requests (port, status, reason, minute);
