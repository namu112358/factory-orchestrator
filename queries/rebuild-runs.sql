-- runs を記録から作り直す（Issue #96。1 行 = 回（リポジトリと Issue と回の番号））
--
-- 何が分かるか:
--   指揮が書いた runs と同じ形の行（owner を除く）。回はリポジトリ（repository。Issue #135）ごとに分ける。
--   `INSERT OR REPLACE INTO runs (repository, issue, run, job, requested_at, fired_at, claimed_at, ended_at, end_kind,
--   outcome, fire_failures, session_id) SELECT * FROM (この問い合わせ)` の形で使い、続けて rebuild-run-owners.sql を流す。
--   migrations/0019_runs.sql は、リポジトリの列を足す前のこの問い合わせ（WITH から最後まで）で、今ある記録から runs を埋めた。
--   1 つのリポジトリ分を見るときは、`SELECT * FROM (この問い合わせ) WHERE repository = 'owner/name'` で絞る。
--
-- 前提（指揮の決め方は src/director.ts の runStatements と src/core/runs.ts の runEnd）:
--   1. 回の行は、次のどれかがある回: 起動の依頼（director_actions の fire。影の間のものも）・起動した試み
--      （routine_fire_attempts の fired）・取れた /claim（routine_claims の claimed = 1）・受けた /done（routine_dones の accepted）・
--      回の終わりになる番の移り（下の 5）。
--   2. job は、いちばん先の起動の依頼の仕事。無ければ起動した試みの仕事、無ければ取れた /claim の仕事。
--   3. requested_at は、いちばん先の起動の依頼を決めた時刻（processed_at。無い古い行は at）。fired_at・session_id は、
--      いちばん先に起動した試みの /fire を呼んだ時刻とセッション。claimed_at は、いちばん先に取れた /claim の時刻。
--   4. fire_failures は、起動した回・起動をあきらめた回だけ、その回の試みのうち 5xx・通信の失敗・やり直しても無駄な応答
--      （error・fatal）の数。ほかは NULL（まだ起動を待っている）。
--      起動の依頼が終わりの形になった後に届いた失敗の結果（受け手が 2 つ重なったとき）は、指揮は数えないが、ここでは数える（まれ）。
--      起動をあきらめたが、番がもう先へ進んでいた回（終わりが fire-failed にならない）は、指揮も書かない（NULL）。
--   5. 終わりは、次のうち、いちばん先のもの（同じ時刻なら /done が先）:
--      a. /done を受けた（accepted）: done。outcome はその終わり方。ended_at は受けた時刻。
--      b. 番の移り（turn_transitions を書いた順（rowid）に並べ、1 つ前の行の run を移る前の回とする。最初の行は 0）のうち、
--         移る前の番が ai か outside で、回の番号が変わったか、human・waiting・done に移ったもの:
--         reason が expire なら expired・fire-failed か fire-timeout なら fire-failed・ほかは superseded。
--         reason が done: で始まる移り（/done を受けた移り）は数えない。ended_at は移りを処理した時刻（processed_at。無ければ at）。
--   6. 終わりの起動をあきらめたのに番が動かなかった回（もう番が先へ進んでいた）は、指揮も終わりを書き直さない（先の終わりのまま）。
--   7. 時刻は UNIX 時刻のミリ秒。
WITH
actions AS (
  SELECT repository, issue, run, job, COALESCE(processed_at, at) AS at,
         ROW_NUMBER() OVER (PARTITION BY repository, issue, run ORDER BY rowid) AS n
  FROM director_actions
  WHERE type = 'fire' AND run IS NOT NULL
),
fired AS (
  SELECT repository, issue, run, job, called_at, session_id,
         ROW_NUMBER() OVER (PARTITION BY repository, issue, run ORDER BY called_at, rowid) AS n
  FROM routine_fire_attempts
  WHERE result = 'fired'
),
failures AS (
  SELECT repository, issue, run, SUM(CASE WHEN result IN ('error', 'fatal') THEN 1 ELSE 0 END) AS n
  FROM routine_fire_attempts
  GROUP BY repository, issue, run
),
claims AS (
  SELECT repository, issue, run, job, received_at,
         ROW_NUMBER() OVER (PARTITION BY repository, issue, run ORDER BY received_at, rowid) AS n
  FROM routine_claims
  WHERE claimed = 1
),
moves AS (
  SELECT repository, issue, run, from_turn, to_turn, reason, COALESCE(processed_at, at) AS at, rowid AS ord,
         COALESCE(LAG(run) OVER (PARTITION BY repository, issue ORDER BY rowid), 0) AS before_run
  FROM turn_transitions
),
ends AS (
  SELECT repository, issue, run, 'done' AS end_kind, outcome, received_at AS at, 0 AS rank, rowid AS ord
  FROM routine_dones
  WHERE result = 'accepted'
  UNION ALL
  SELECT repository, issue, before_run,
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
  SELECT repository, issue, run, end_kind, outcome, at,
         ROW_NUMBER() OVER (PARTITION BY repository, issue, run ORDER BY at, rank, ord) AS n
  FROM ends
),
keys AS (
  SELECT repository, issue, run FROM actions
  UNION SELECT repository, issue, run FROM fired
  UNION SELECT repository, issue, run FROM claims
  UNION SELECT repository, issue, run FROM ends
)
SELECT
  k.repository,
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
LEFT JOIN actions AS a ON a.repository = k.repository AND a.issue = k.issue AND a.run = k.run AND a.n = 1
LEFT JOIN fired AS f ON f.repository = k.repository AND f.issue = k.issue AND f.run = k.run AND f.n = 1
LEFT JOIN failures AS x ON x.repository = k.repository AND x.issue = k.issue AND x.run = k.run
LEFT JOIN claims AS c ON c.repository = k.repository AND c.issue = k.issue AND c.run = k.run AND c.n = 1
LEFT JOIN first_end AS e ON e.repository = k.repository AND e.issue = k.issue AND e.run = k.run AND e.n = 1
ORDER BY k.repository, k.issue, k.run
