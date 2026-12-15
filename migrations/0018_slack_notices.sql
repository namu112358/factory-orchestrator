-- 人の番の Slack の知らせ（Issue #71）。1 通を 1 行にする。
--
-- dm: 人の番に入った Issue の、対応する人への DM（宛先ごとに 1 行。id は「指揮が入りごとに付けた ID:宛先の ID」）。
--     送らなかったとき（影・トークンが無い・宛先が無い）は、宛先を NULL にして、入りごとに 1 行（id は入りの ID）。
-- digest: 毎時のまとめ（時間帯ごとに 1 行。id は digest:<時間帯の始まり>）。
-- 同じ id の行を 2 回作らないことで、配り直しでも 2 通にしない。送っている途中の行は result が NULL（lease_until まで、ほかの受け手は待つ）。
-- 文面・Issue の題・トークンは残さない。新しい表なので、今ある行には触らない。
CREATE TABLE slack_notices (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('dm', 'digest')),
  issue INTEGER,                     -- dm: Issue の番号（digest は NULL）
  count INTEGER,                     -- digest: まとめに入れた Issue の件数（dm は NULL）
  slack_id TEXT,                     -- 宛先の Slack の ID（dm: 利用者・digest: チャンネル。送らなかったときは NULL）
  reason TEXT,                       -- dm: 人の番の理由（core/slack.ts の HumanReason）
  result TEXT CHECK (result IN ('sent', 'skipped', 'retry', 'gave-up')),
                                     -- sent: 送った・skipped: 送らなかった（detail に理由）・retry: 遅らせてやり直す・
                                     -- gave-up: あきらめた（やり直しても無駄な答え・受け直しの上限）。NULL: 送っている途中
  detail TEXT,                       -- skipped の理由（not-live・no-token・left・bad-slack-users・no-slack-user・no-channel・closed・github）
  http_status INTEGER,               -- 最後に受けた Slack の応答の状態（呼ばなかった・通信の失敗は NULL）
  slack_error TEXT,                  -- Slack の答えの error の語（無ければ NULL）
  attempts INTEGER NOT NULL DEFAULT 0, -- Slack を呼んだ回数
  lease_until INTEGER,               -- 送っている受け手の印の期限（送り終えたら NULL）
  at INTEGER NOT NULL                -- 結果が決まった時刻（送っている途中は、送り始めた時刻）
);

CREATE INDEX slack_notices_issue ON slack_notices (issue, at);
CREATE INDEX slack_notices_kind ON slack_notices (kind, at);
