-- 古い出来事の記録・渡し直しの失敗の数・毎時の突き合わせの記録。本文・コメントの文・タイトルは残さない。
-- 時刻はすべて UNIX 時刻のミリ秒（src/core/ の時刻とそろえる）。

-- 受け箱: 指揮へ渡すのに失敗した回数と、最後の失敗の理由。決まった回数（src/core/retry.ts）を超えたら飛ばす
ALTER TABLE director_inbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE director_inbox ADD COLUMN last_error TEXT;      -- 最後の失敗の理由（200 文字で切る）
ALTER TABLE director_inbox ADD COLUMN skipped_at INTEGER;   -- 飛ばした時刻（飛ばしていなければ NULL）

DROP INDEX director_inbox_pending;
CREATE INDEX director_inbox_pending ON director_inbox (received_at, delivery_id)
  WHERE forwarded_at IS NULL AND skipped_at IS NULL;

-- 移り・することに、指揮が処理した時刻（指揮の時計）を足す。at は出来事の時刻（出来事の行）か指揮の時刻（関門・期限切れ）で、
-- 受け箱から遅れて渡された出来事では、処理した順と並びが食い違う。処理した順に並べるときは processed_at を使う（前の行は NULL）
ALTER TABLE turn_transitions ADD COLUMN processed_at INTEGER;
ALTER TABLE director_actions ADD COLUMN processed_at INTEGER;
CREATE INDEX turn_transitions_processed ON turn_transitions (issue, processed_at);

-- 指揮が、Issue ごとの最後の時刻より古いので、状態を変えずに捨てた出来事（src/core/order.ts）
CREATE TABLE director_stale_events (
  id TEXT PRIMARY KEY,
  issue INTEGER NOT NULL,
  event_type TEXT NOT NULL,          -- 番の出来事の種類（ready・unready など）
  event_at INTEGER NOT NULL,         -- 出来事の時刻
  last_at INTEGER NOT NULL,          -- そのときの Issue の最後の時刻
  delivery_id TEXT NOT NULL,         -- 配送の ID
  at INTEGER NOT NULL                -- 指揮が受けた時刻
);

CREATE INDEX director_stale_events_issue ON director_stale_events (issue, at);

-- 毎時の突き合わせ（と渡し直し）の 1 回ごとの記録。食い違いが無くても 1 行
CREATE TABLE reconcile_runs (
  id TEXT PRIMARY KEY,
  window_at INTEGER NOT NULL,        -- 時間帯（Cron の予定の時刻を時に切り捨てた時刻）
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'skipped', 'failed', 'rate-limited')),
  detail TEXT,                       -- 飛ばした・失敗した理由（本文は入れない）
  api_calls INTEGER NOT NULL,        -- GitHub の API を呼んだ回数
  issues INTEGER,                    -- 読んだ開いている Issue の数
  prs INTEGER,                       -- 読んだ PR の数（Issue を引けたもの）
  fixes INTEGER NOT NULL,            -- 直した食い違いの数
  records INTEGER NOT NULL,          -- 記録だけにした食い違いの数
  forwarded INTEGER NOT NULL,        -- 渡し直せた出来事の数
  forward_failed INTEGER NOT NULL,   -- 渡し直しに失敗した出来事の数
  forward_skipped INTEGER NOT NULL   -- 失敗が続いて飛ばした出来事の数
);

CREATE INDEX reconcile_runs_window ON reconcile_runs (window_at);

-- 突き合わせで見つけた食い違い。食い違いの無い Issue には書かない。同じ時間帯・Issue・理由は 1 行
CREATE TABLE reconcile_fixes (
  id TEXT PRIMARY KEY,               -- 直したものは配送の ID（reconcile:<時間帯>:<Issue>:<理由>）と同じ
  run_id TEXT NOT NULL,              -- reconcile_runs の id
  issue INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('fix', 'record')), -- fix: 指揮に渡して直した・record: 記録だけ
  from_turn TEXT NOT NULL,           -- 前の番（指揮が知らない Issue は human）
  to_turn TEXT,                      -- 後の番（core の decide で決めた番。関門を通る前。記録だけなら NULL）
  reason TEXT NOT NULL,              -- 食い違いの理由（ready・merged・ci-failed など）
  event TEXT,                        -- 渡した番の出来事の JSON（記録だけなら NULL）
  at INTEGER NOT NULL
);

CREATE INDEX reconcile_fixes_issue ON reconcile_fixes (issue, at);
