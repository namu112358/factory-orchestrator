-- pull_requests を github_events から作り直す（Issue #79。1 行 = PR（リポジトリと PR の番号。Issue #135））
--
-- 何が分かるか:
--   オーケストレーターが書いた pull_requests と同じ形の行。オーケストレーターの記録の書き込みが止まっていた・表を作り直したいときに、
--   `INSERT OR REPLACE INTO pull_requests SELECT * FROM (この問い合わせ)` の形で使う。
--
-- 前提:
--   1. 読むのは github_events の fact（migrations/0016_pr_entities.sql で足した列）の入った pull_request の行だけ。
--      列を足す前に受けた行は fact が NULL なので、そこからは作れない（その PR は出ないか、足した後の出来事の分だけで出る）。
--   2. 今の姿（issue・head_ref・author・merged_at・closed_at・merge_sha）は、updated_at がいちばん新しい出来事のもの
--      （同じなら、受けた時刻が後のもの）。opened_at は最初のもの、ready_at は最も早いもの。
--   3. 時刻は UNIX 時刻のミリ秒。
WITH facts AS (
  SELECT
    repository,
    json_extract(fact, '$.pr') AS pr,
    json_extract(fact, '$.issue') AS issue,
    json_extract(fact, '$.headRef') AS head_ref,
    json_extract(fact, '$.author') AS author,
    json_extract(fact, '$.openedAt') AS opened_at,
    json_extract(fact, '$.readyAt') AS ready_at,
    json_extract(fact, '$.mergedAt') AS merged_at,
    json_extract(fact, '$.closedAt') AS closed_at,
    json_extract(fact, '$.mergeSha') AS merge_sha,
    json_extract(fact, '$.updatedAt') AS updated_at,
    received_at,
    delivery_id
  FROM github_events
  WHERE event = 'pull_request' AND fact IS NOT NULL
),
ranked AS (
  SELECT
    *,
    ROW_NUMBER() OVER (
      PARTITION BY repository, pr ORDER BY updated_at DESC, received_at DESC, delivery_id DESC
    ) AS n,
    MIN(opened_at) OVER (PARTITION BY repository, pr) AS first_opened_at,
    MIN(ready_at) OVER (PARTITION BY repository, pr) AS first_ready_at
  FROM facts
)
SELECT
  repository,
  pr,
  issue,
  head_ref,
  author,
  first_opened_at AS opened_at,
  first_ready_at AS ready_at,
  merged_at,
  closed_at,
  merge_sha,
  updated_at
FROM ranked
WHERE n = 1
ORDER BY repository, pr;
