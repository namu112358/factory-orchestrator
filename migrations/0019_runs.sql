-- 回とセッションを、実体の表として持つ。回の列の名前を run にそろえる（Issue #96。データの設計の 2。設計は Issue #67 のコメント）。
--
-- 今ある表・行は消さない。routine_fires は残す（指揮は書かなくなり、読む所は runs に替える。消すのは別の Issue で、行の数を確かめてから）。
-- 時刻はすべて UNIX 時刻のミリ秒。
--
-- 外部キーの制約は付けない（#79 の方針。/claim・/done・OTel の記録は、起動の依頼より先に届くことがあり、制約があると
-- 指揮の記録の batch が丸ごと止まる）。表の間は (issue, run)・session_id の列で結ぶ。
--
-- 配る順: Worker を先に配り、その後で、このマイグレーションを当てる。
--   新しい Worker は、当てる前の D1 では、回の列を round として書き（src/run-column.ts）、sessions を書かない。指揮の記録は
--   runs が無いので D1 に書けず、送り待ちに溜まる（「すること」は先に送るので、番の移り・起動・ラベルの写しは進む。#79）。
--   当てた後に、溜まった記録を書く。前の Worker が、当てた後の D1 に round の列で書くと、知らせと OTel の記録の書き込みが落ちる
--   （記録と受け箱の INSERT が同じ batch なので、生存の知らせも指揮に届かず、作業中の回が期限切れで出し直されうる）。

-- 1. 回の列の名前を run にそろえる（行は保つ。索引は SQLite が書き直す）。外から届く名前（resource の factory.round・
--    フックの知らせの round）は変えない。受け口が run の列に入れる。
ALTER TABLE session_signals RENAME COLUMN round TO run;
ALTER TABLE otel_events RENAME COLUMN round TO run;
ALTER TABLE otel_metrics RENAME COLUMN round TO run;
ALTER TABLE otel_spans RENAME COLUMN round TO run;

-- 2. 回（Issue の 1 回の仕事）。1 回につき 1 行。指揮が書き直す（src/director.ts の runStatements）。
--    記録（director_actions・routine_fire_attempts・routine_claims・routine_dones・turn_transitions）から作り直せる
--    （queries/rebuild-runs.sql）。
CREATE TABLE runs (
  issue INTEGER NOT NULL,
  run INTEGER NOT NULL,              -- 回の番号
  job TEXT,                          -- 仕事（refine・implement・fix・rereview。記録から分からなければ NULL）
  requested_at INTEGER,              -- 指揮が起動を決めた時刻（起動の依頼を積んだ時刻。影の間のものも）
  fired_at INTEGER,                  -- /fire が通った時刻（起動した試みの、/fire を呼んだ時刻）
  claimed_at INTEGER,                -- /claim で取れた時刻
  ended_at INTEGER,                  -- 終わった時刻
  end_kind TEXT CHECK (end_kind IN ('done', 'expired', 'fire-failed', 'superseded')),
                                     -- 終わり方。done: /done を受けた・expired: 期限切れ・fire-failed: 起動をあきらめた・
                                     -- superseded: 人の操作などで、回が先へ進んだ（番が移った・次の回が始まった）。まだなら NULL
  outcome TEXT,                      -- /done の終わり方（end_kind が done のときだけ）
  fire_failures INTEGER,             -- 起動の 5xx・通信の失敗の回数（routine_fires.failures と同じ。起動した・あきらめたときに埋める）
  session_id TEXT,                   -- /fire が返したセッションの ID（取った回のセッションと違うことがあるので、sessions とは別に持つ）
  PRIMARY KEY (issue, run)
);

CREATE INDEX runs_requested ON runs (requested_at);

-- 3. セッション（OTel の session.id）。1 つのセッションにつき 1 行。受け口が、記録を受けるたびに otel_events から書き直す
--    （src/otlp.ts の sessionStatement。queries/rebuild-sessions.sql と同じ決め方）。1 つの回にセッションが 2 つ以上あってよい
--    （出し直し・古い回の居残り）。
CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY,       -- OTel の session.id
  issue INTEGER,                     -- resource の factory.issue（無ければ NULL）
  run INTEGER,                       -- resource の factory.round（無ければ NULL）
  ccr_session_id TEXT,               -- ccr.session.id（クラウドのセッション）
  model TEXT,                        -- いちばん多く API を呼んだモデル（記録に無ければ NULL）
  first_at INTEGER,                  -- 最初の記録の時刻
  last_at INTEGER                    -- 最後の記録の時刻
);

CREATE INDEX sessions_run ON sessions (issue, run);

-- 4. 今ある記録から runs を埋める（下の文は queries/rebuild-runs.sql の WITH から最後までと同じ。test/worker/runs.test.ts が確かめる）。
INSERT INTO runs
  (issue, run, job, requested_at, fired_at, claimed_at, ended_at, end_kind, outcome, fire_failures, session_id)
WITH
actions AS (
  SELECT issue, run, job, COALESCE(processed_at, at) AS at,
         ROW_NUMBER() OVER (PARTITION BY issue, run ORDER BY rowid) AS n
  FROM director_actions
  WHERE type = 'fire' AND run IS NOT NULL
),
fired AS (
  SELECT issue, run, job, called_at, session_id,
         ROW_NUMBER() OVER (PARTITION BY issue, run ORDER BY called_at, rowid) AS n
  FROM routine_fire_attempts
  WHERE result = 'fired'
),
failures AS (
  SELECT issue, run, SUM(CASE WHEN result IN ('error', 'fatal') THEN 1 ELSE 0 END) AS n
  FROM routine_fire_attempts
  GROUP BY issue, run
),
claims AS (
  SELECT issue, run, job, received_at,
         ROW_NUMBER() OVER (PARTITION BY issue, run ORDER BY received_at, rowid) AS n
  FROM routine_claims
  WHERE claimed = 1
),
moves AS (
  SELECT issue, run, from_turn, to_turn, reason, COALESCE(processed_at, at) AS at, rowid AS ord,
         COALESCE(LAG(run) OVER (PARTITION BY issue ORDER BY rowid), 0) AS before_run
  FROM turn_transitions
),
ends AS (
  SELECT issue, run, 'done' AS end_kind, outcome, received_at AS at, 0 AS rank, rowid AS ord
  FROM routine_dones
  WHERE result = 'accepted'
  UNION ALL
  SELECT issue, before_run,
         CASE
           WHEN reason = 'expire' THEN 'expired'
           WHEN reason IN ('fire-failed', 'fire-timeout') THEN 'fire-failed'
           ELSE 'superseded'
         END,
         NULL, at, 1, ord
  FROM moves
  WHERE before_run > 0
    AND from_turn IN ('ai', 'outside')
    AND (run <> before_run OR to_turn IN ('human', 'waiting', 'done'))
    AND reason NOT LIKE 'done:%'
),
first_end AS (
  SELECT issue, run, end_kind, outcome, at,
         ROW_NUMBER() OVER (PARTITION BY issue, run ORDER BY at, rank, ord) AS n
  FROM ends
),
keys AS (
  SELECT issue, run FROM actions
  UNION SELECT issue, run FROM fired
  UNION SELECT issue, run FROM claims
  UNION SELECT issue, run FROM ends
)
SELECT
  k.issue,
  k.run,
  COALESCE(a.job, f.job, c.job) AS job,
  a.at AS requested_at,
  f.called_at AS fired_at,
  c.received_at AS claimed_at,
  e.at AS ended_at,
  e.end_kind,
  e.outcome,
  CASE
    WHEN f.called_at IS NOT NULL OR e.end_kind = 'fire-failed' THEN COALESCE(x.n, 0)
  END AS fire_failures,
  f.session_id
FROM keys AS k
LEFT JOIN actions AS a ON a.issue = k.issue AND a.run = k.run AND a.n = 1
LEFT JOIN fired AS f ON f.issue = k.issue AND f.run = k.run AND f.n = 1
LEFT JOIN failures AS x ON x.issue = k.issue AND x.run = k.run
LEFT JOIN claims AS c ON c.issue = k.issue AND c.run = k.run AND c.n = 1
LEFT JOIN first_end AS e ON e.issue = k.issue AND e.run = k.run AND e.n = 1
ORDER BY k.issue, k.run;

-- 5. routine_fires の今の行を runs に入れる（上の記録で埋まらなかった値だけ。起動をあきらめた回で、終わりの無いものは fire-failed）。
INSERT INTO runs (issue, run, job, fired_at, ended_at, end_kind, fire_failures, session_id)
SELECT
  issue,
  run,
  job,
  CASE WHEN status = 'fired' THEN at END,
  CASE WHEN status = 'failed' THEN at END,
  CASE WHEN status = 'failed' THEN 'fire-failed' END,
  failures,
  session_id
FROM routine_fires
WHERE true
ON CONFLICT (issue, run) DO UPDATE SET
  job = COALESCE(runs.job, excluded.job),
  fired_at = COALESCE(runs.fired_at, excluded.fired_at),
  ended_at = CASE WHEN runs.end_kind IS NULL THEN excluded.ended_at ELSE runs.ended_at END,
  end_kind = COALESCE(runs.end_kind, excluded.end_kind),
  fire_failures = COALESCE(runs.fire_failures, excluded.fire_failures),
  session_id = COALESCE(runs.session_id, excluded.session_id);

-- 6. 今ある記録から sessions を埋める（下の文は queries/rebuild-sessions.sql の SELECT から最後までと同じ）。
INSERT INTO sessions (session_id, issue, run, ccr_session_id, model, first_at, last_at)
SELECT
  e.session_id,
  (SELECT x.issue FROM otel_events AS x
   WHERE x.session_id = e.session_id AND x.issue IS NOT NULL
   ORDER BY x.at DESC, x.id DESC LIMIT 1) AS issue,
  (SELECT x.run FROM otel_events AS x
   WHERE x.session_id = e.session_id AND x.issue IS NOT NULL
   ORDER BY x.at DESC, x.id DESC LIMIT 1) AS run,
  (SELECT x.ccr_session_id FROM otel_events AS x
   WHERE x.session_id = e.session_id AND x.ccr_session_id IS NOT NULL
   ORDER BY x.at DESC, x.id DESC LIMIT 1) AS ccr_session_id,
  (SELECT x.model FROM otel_events AS x
   WHERE x.session_id = e.session_id AND x.name = 'claude_code.api_request' AND x.model IS NOT NULL
   GROUP BY x.model ORDER BY COUNT(*) DESC, x.model LIMIT 1) AS model,
  MIN(e.at) AS first_at,
  MAX(e.at) AS last_at
FROM otel_events AS e
WHERE e.session_id IS NOT NULL
GROUP BY e.session_id
ORDER BY e.session_id;

-- 7. ビュー: 1 行 = 回。runs に、その回のセッションの otel_events から、道具の呼び出しの数・その失敗の数・API の呼び出しの数・
--    トークン・費用（米ドル。Claude Code の見積もり）・いちばん多く API を呼んだモデルを足す。
--    その回のセッション: sessions の issue・run がその回のもの。issue・run の無いセッション（Routine では、たいてい無い）は、
--    /claim で名乗ったセッションの ID（routine_claims の claimed = 1）で、取った回に結ぶ。同じセッションが 2 つの回を取ったときは、
--    両方の回に足す（記録の時刻では分けない）。記録の無い回は、数が 0・model が NULL。
CREATE VIEW run_costs AS
WITH run_sessions AS (
  SELECT issue, run, session_id FROM sessions WHERE issue IS NOT NULL AND run IS NOT NULL
  UNION
  SELECT c.issue, c.run, c.session_id
  FROM routine_claims AS c
  JOIN sessions AS s ON s.session_id = c.session_id
  WHERE c.claimed = 1 AND (s.issue IS NULL OR s.run IS NULL)
),
usage AS (
  SELECT
    rs.issue,
    rs.run,
    COUNT(DISTINCT rs.session_id) AS sessions,
    SUM(CASE WHEN e.name = 'claude_code.tool_result' THEN 1 ELSE 0 END) AS tool_calls,
    SUM(CASE WHEN e.name = 'claude_code.tool_result' AND e.success = 0 THEN 1 ELSE 0 END) AS tool_failures,
    SUM(CASE WHEN e.name = 'claude_code.api_request' THEN 1 ELSE 0 END) AS api_requests,
    SUM(COALESCE(e.input_tokens, 0)) AS input_tokens,
    SUM(COALESCE(e.output_tokens, 0)) AS output_tokens,
    SUM(COALESCE(e.cache_read_tokens, 0)) AS cache_read_tokens,
    SUM(COALESCE(e.cache_creation_tokens, 0)) AS cache_creation_tokens,
    SUM(COALESCE(e.cost_usd, 0)) AS cost_usd
  FROM run_sessions AS rs
  JOIN otel_events AS e ON e.session_id = rs.session_id
  GROUP BY rs.issue, rs.run
),
models AS (
  SELECT
    rs.issue,
    rs.run,
    e.model,
    ROW_NUMBER() OVER (PARTITION BY rs.issue, rs.run ORDER BY COUNT(*) DESC, e.model) AS n
  FROM run_sessions AS rs
  JOIN otel_events AS e ON e.session_id = rs.session_id
  WHERE e.name = 'claude_code.api_request' AND e.model IS NOT NULL
  GROUP BY rs.issue, rs.run, e.model
)
SELECT
  r.issue,
  r.run,
  r.job,
  r.requested_at,
  r.fired_at,
  r.claimed_at,
  r.ended_at,
  r.end_kind,
  r.outcome,
  r.fire_failures,
  COALESCE(u.sessions, 0) AS sessions,
  COALESCE(u.tool_calls, 0) AS tool_calls,
  COALESCE(u.tool_failures, 0) AS tool_failures,
  COALESCE(u.api_requests, 0) AS api_requests,
  COALESCE(u.input_tokens, 0) AS input_tokens,
  COALESCE(u.output_tokens, 0) AS output_tokens,
  COALESCE(u.cache_read_tokens, 0) AS cache_read_tokens,
  COALESCE(u.cache_creation_tokens, 0) AS cache_creation_tokens,
  ROUND(COALESCE(u.cost_usd, 0), 6) AS cost_usd,
  m.model
FROM runs AS r
LEFT JOIN usage AS u ON u.issue = r.issue AND u.run = r.run
LEFT JOIN models AS m ON m.issue = r.issue AND m.run = r.run AND m.n = 1;

-- 8. ビュー: 1 行 = 番の区間（同じ Issue の turn_transitions の隣り合う 2 行）。turn・run は区間に入った移りの後の番と回。
--    enter_reason・exit_reason は、入った移りと出た移りの reason。まだ出ていない区間（Issue のいちばん新しい移りの後。done も）は、
--    to_at・ms・exit_reason が NULL。並びは移りの時刻（at。出来事の時刻）、同じなら書いた順（rowid。queries/phase-durations.sql と同じ）。
CREATE VIEW turn_intervals AS
SELECT
  issue,
  to_turn AS turn,
  run,
  at AS from_at,
  LEAD(at) OVER w AS to_at,
  LEAD(at) OVER w - at AS ms,
  reason AS enter_reason,
  LEAD(reason) OVER w AS exit_reason
FROM turn_transitions
WINDOW w AS (PARTITION BY issue ORDER BY at, rowid);
