-- reviews を github_events から作り直す（Issue #79。1 行 = 出したレビュー）
--
-- 何が分かるか:
--   オーケストレーターが書いた reviews と同じ形の行。`INSERT OR IGNORE INTO reviews SELECT * FROM (この問い合わせ)` の形で使う。
--
-- 前提:
--   1. 読むのは github_events の fact（migrations/0016_pr_entities.sql で足した列）の入った pull_request_review の行だけ
--      （受け口は、submitted で ID と PR の番号のあるものにだけ fact を入れる）。列を足す前の行からは作れない。
--   2. 指摘の件数は、受け口が本文から数えた値（src/github/core/pulls.ts の countFindings）。本文は残していないので、数え方を
--      変えても、前の行は数え直せない。
--   3. 同じレビューの ID の出来事が 2 つあれば（送り直し）、先に受けたものを使う。時刻は UNIX 時刻のミリ秒。
WITH facts AS (
  SELECT
    json_extract(fact, '$.id') AS id,
    json_extract(fact, '$.pr') AS pr,
    json_extract(fact, '$.sha') AS sha,
    json_extract(fact, '$.reviewer') AS reviewer,
    json_extract(fact, '$.reviewerKind') AS reviewer_kind,
    json_extract(fact, '$.state') AS state,
    json_extract(fact, '$.blocking') AS blocking_count,
    json_extract(fact, '$.nonblocking') AS nonblocking_count,
    json_extract(fact, '$.parsed') AS parsed,
    json_extract(fact, '$.submittedAt') AS submitted_at,
    repository,
    ROW_NUMBER() OVER (
      PARTITION BY json_extract(fact, '$.id') ORDER BY received_at, delivery_id
    ) AS n
  FROM github_events
  WHERE event = 'pull_request_review' AND fact IS NOT NULL
)
SELECT
  id, pr, sha, reviewer, reviewer_kind, state, blocking_count, nonblocking_count, parsed, submitted_at,
  repository
FROM facts
WHERE n = 1
ORDER BY id;
