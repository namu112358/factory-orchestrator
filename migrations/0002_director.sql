-- 指揮（Durable Object の Director）まわりの記録。本文・コメントの文・タイトルは残さない。
-- 時刻はすべて UNIX 時刻のミリ秒（src/core/ の時刻とそろえる）。

-- 指揮へ渡す出来事の受け箱。受け口が、出来事・知らせと同じ batch で入れる。
-- 指揮に渡せたら forwarded_at を埋める。埋まっていない行は、同じ配送が届いたときと毎時の Cron で渡し直す。
-- 指揮は配送の ID で重複を捨てるので、渡し直しても状態は 2 回変わらない。
CREATE TABLE director_inbox (
  delivery_id TEXT PRIMARY KEY,      -- GitHub は X-GitHub-Delivery、知らせは 'signal:' と session_signals の id
  issue INTEGER NOT NULL,            -- Issue の番号
  event TEXT NOT NULL,               -- 番の出来事（src/core/types.ts の TurnEvent）の JSON
  received_at INTEGER NOT NULL,      -- 受けた時刻
  forwarded_at INTEGER               -- 指揮に渡せた時刻（まだなら NULL）
);

CREATE INDEX director_inbox_pending ON director_inbox (received_at) WHERE forwarded_at IS NULL;

-- 番の移り。番か回の番号が変わるたびに 1 行（id は指揮が付ける。書き直しても 1 行）
CREATE TABLE turn_transitions (
  id TEXT PRIMARY KEY,
  issue INTEGER NOT NULL,
  from_turn TEXT NOT NULL,           -- 前の番（ai・outside・human・waiting・done）
  to_turn TEXT NOT NULL,             -- 後の番
  reason TEXT NOT NULL,              -- 番の出来事の種類（ready・pr-opened など）・gate（関門）・expire（期限切れ）
  run INTEGER NOT NULL,              -- 後の回の番号
  delivery_id TEXT,                  -- 元の配送の ID（関門・期限切れは NULL）
  at INTEGER NOT NULL                -- 移った時刻
);

CREATE INDEX turn_transitions_issue ON turn_transitions (issue, at);

-- 指揮が決めた「すること」。影の間は、するはずだったことを残すだけ（shadow = 1）
CREATE TABLE director_actions (
  id TEXT PRIMARY KEY,
  issue INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('fire', 'label')), -- fire: Routine の起動を頼む・label: ラベルを写す
  run INTEGER,                       -- fire の回の番号
  job TEXT,                          -- fire の仕事（implement・rereview）
  label_add TEXT,                    -- label で付けるラベル（JSON の配列）
  label_remove TEXT,                 -- label で外すラベル（JSON の配列）
  shadow INTEGER NOT NULL CHECK (shadow IN (0, 1)), -- 1: 影（送っていない）・0: 送る口に渡した
  reason TEXT NOT NULL,              -- turn_transitions の reason と同じ
  delivery_id TEXT,                  -- 元の配送の ID（関門・期限切れは NULL）
  at INTEGER NOT NULL                -- 決めた時刻
);

CREATE INDEX director_actions_issue ON director_actions (issue, at);
