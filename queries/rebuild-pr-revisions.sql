-- pr_revisions を github_events から作り直す（Issue #79。1 行 = PR の版（リポジトリと PR と頭の commit。Issue #135））
--
-- 何が分かるか:
--   オーケストレーターが書いた pr_revisions と同じ形の行。`INSERT OR REPLACE INTO pr_revisions SELECT * FROM (この問い合わせ)` の形で使う。
--
-- 前提:
--   1. 読むのは github_events の fact（migrations/0016_pr_entities.sql で足した列）の入った行だけ。PR の版は、
--      pull_request は PR の頭（headSha）、チェックとレビューは、その commit（sha）。列を足す前の行からは作れない。
--   2. first_seen_at は、その版の出来事を最初に受けた時刻。seq は、PR ごとに first_seen_at の順（同じなら配送の ID の順）。
--      オーケストレーターは受け口が受けた時刻で決めるので、同じ値になる（受け口が受けた順と、オーケストレーターが処理した順が違うときだけ、seq がずれうる）。
--   3. 差分の大きさは、その版の pull_request の出来事のうち、受けた時刻がいちばん後のもの。
--   4. run（版を積んだ回）は、オーケストレーターの台帳が無いので記録から近い値を出す（オーケストレーターの決め方は src/github/core/pulls.ts の revisionRun）:
--      a. その Issue で、最初に見た時刻までに取られた（routine_claims の claimed = 1）いちばん新しい回で、その時刻より前に、
--         その回の AI の番を出た移り（turn_transitions の from_turn = 'ai'。processed_at で比べる）が無いもの。
--      b. a が無ければ、最初に見た時刻の前 10 分（REVISION_GRACE_MS）の内に pr-created・fixed で受けた /done
--         （routine_dones の accepted）の回で、その時刻までに、もっと新しい回への移りが無いもの。
--      ほかは NULL。同じミリ秒の前後は見分けない。
--   5. 時刻は UNIX 時刻のミリ秒。
WITH facts AS (
  SELECT
    repository,
    json_extract(fact, '$.pr') AS pr,
    CASE json_extract(fact, '$.kind')
      WHEN 'pull' THEN json_extract(fact, '$.headSha')
      ELSE json_extract(fact, '$.sha')
    END AS sha,
    json_extract(fact, '$.kind') AS kind,
    json_extract(fact, '$.issue') AS issue,
    json_extract(fact, '$.additions') AS additions,
    json_extract(fact, '$.deletions') AS deletions,
    json_extract(fact, '$.changedFiles') AS changed_files,
    received_at,
    delivery_id
  FROM github_events
  WHERE fact IS NOT NULL
),
keyed AS (
  SELECT * FROM facts WHERE pr IS NOT NULL AND sha IS NOT NULL
),
revisions AS (
  SELECT
    repository,
    pr,
    sha,
    MIN(received_at) AS first_seen_at,
    MIN(delivery_id) AS first_delivery,
    (SELECT k2.issue FROM keyed AS k2
      WHERE k2.repository = keyed.repository AND k2.pr = keyed.pr AND k2.sha = keyed.sha
        AND k2.issue IS NOT NULL
      ORDER BY k2.received_at, k2.delivery_id LIMIT 1) AS issue
  FROM keyed
  GROUP BY repository, pr, sha
),
sized AS (
  SELECT
    repository,
    pr,
    sha,
    additions,
    deletions,
    changed_files,
    ROW_NUMBER() OVER (
      PARTITION BY repository, pr, sha ORDER BY received_at DESC, delivery_id DESC
    ) AS n
  FROM keyed
  WHERE kind = 'pull' AND additions IS NOT NULL
)
SELECT
  r.repository,
  r.pr,
  r.sha,
  ROW_NUMBER() OVER (
    PARTITION BY r.repository, r.pr ORDER BY r.first_seen_at, r.first_delivery
  ) AS seq,
  r.issue,
  COALESCE((
    SELECT c.run FROM routine_claims AS c
    WHERE c.repository = r.repository AND c.issue = r.issue AND c.claimed = 1 AND c.received_at <= r.first_seen_at
      AND NOT EXISTS (
        SELECT 1 FROM turn_transitions AS t
        WHERE t.repository = c.repository AND t.issue = c.issue AND t.from_turn = 'ai' AND t.run = c.run
          AND t.processed_at < r.first_seen_at
      )
    ORDER BY c.received_at DESC LIMIT 1
  ), (
    SELECT d.run FROM routine_dones AS d
    WHERE d.repository = r.repository AND d.issue = r.issue AND d.result = 'accepted' AND d.outcome IN ('pr-created', 'fixed')
      AND d.received_at <= r.first_seen_at AND r.first_seen_at - d.received_at <= 600000
      AND NOT EXISTS (
        SELECT 1 FROM turn_transitions AS t
        WHERE t.repository = d.repository AND t.issue = d.issue AND t.run > d.run AND t.processed_at <= r.first_seen_at
      )
    ORDER BY d.received_at DESC LIMIT 1
  )) AS run,
  s.additions,
  s.deletions,
  s.changed_files,
  r.first_seen_at
FROM revisions AS r
LEFT JOIN sized AS s
  ON s.repository = r.repository AND s.pr = r.pr AND s.sha = r.sha AND s.n = 1
ORDER BY r.repository, r.pr, seq;
