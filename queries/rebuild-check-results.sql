-- check_results を github_events から作り直す（Issue #79。1 行 = 終わったチェック）
--
-- 何が分かるか:
--   オーケストレーターが書いた check_results と同じ形の行。`INSERT OR IGNORE INTO check_results SELECT * FROM (この問い合わせ)` の形で使う。
--
-- 前提:
--   1. 読むのは github_events の fact（migrations/0016_pr_entities.sql で足した列）の入った check_run の行だけ
--      （受け口は、completed で ID と名前のあるものにだけ fact を入れる）。列を足す前の行からは作れない。
--   2. 同じチェックの ID の出来事が 2 つあれば（送り直し）、先に受けたものを使う（オーケストレーターも、先に書いたものを残す）。
--   3. 時刻は UNIX 時刻のミリ秒。
WITH facts AS (
  SELECT
    json_extract(fact, '$.id') AS id,
    json_extract(fact, '$.pr') AS pr,
    json_extract(fact, '$.sha') AS sha,
    json_extract(fact, '$.name') AS name,
    json_extract(fact, '$.appSlug') AS app_slug,
    json_extract(fact, '$.conclusion') AS conclusion,
    json_extract(fact, '$.startedAt') AS started_at,
    json_extract(fact, '$.completedAt') AS completed_at,
    repository,
    ROW_NUMBER() OVER (
      PARTITION BY json_extract(fact, '$.id') ORDER BY received_at, delivery_id
    ) AS n
  FROM github_events
  WHERE event = 'check_run' AND fact IS NOT NULL
)
SELECT id, pr, sha, name, app_slug, conclusion, started_at, completed_at, repository
FROM facts
WHERE n = 1
ORDER BY id;
