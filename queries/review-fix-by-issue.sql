-- レビューの指摘と直しの回数（Issue ごと。PR の版・Pullfrog のレビュー・CI のチェック・回の表から）
--
-- 何が分かるか:
--   Issue ごとに、PR の版がいくつ出て、Pullfrog に何件止められ、直しの回が何回あり、CI が何回落ちたか。
--   PR の大きさ（変えた行数・ファイルの数）と並べて出す（Issue #199）。
--
-- 読み方（1 行 = リポジトリと Issue の組。review_rounds に issue のある版が 1 つでもある組。repository・issue の昇順）:
--   repository           リポジトリ（owner/name。docs/design/repositories.md。1 つだけ見るときは外側の WHERE で絞る）
--   revisions            版の数（人の push で増えた版も入る）
--   blocking_total       Pullfrog の止める指摘の合計（読めたレビューだけの合計。読めたものが無ければ NULL）
--   nonblocking_total    Pullfrog の止めない指摘の合計（同じ）
--   reviewed_revisions   読めた Pullfrog のレビューがある版の数（review_parsed = 1）
--   unparsed_reviews     読めなかった Pullfrog のレビューの版の数（review_parsed = 0。指摘の合計に入らない）
--   additions・deletions・changed_files
--                        版の大きさの合計（大きさが分かった版だけの合計。分かった版が無ければ NULL）
--   sized_revisions      大きさが分かった版の数（additions が NULL でない版）
--   last_additions・last_deletions・last_changed_files
--                        最後の版（first_seen_at が最も新しい版。同じ時刻なら pr・seq が大きいほう）の大きさ
--   fix_runs             runs の job = 'fix' の回の数（無ければ 0）
--   ci_failures          CI のチェック（check）が failure で終わった行の数（流し直しの分も数える。無ければ 0）
--   ci_failed_revisions  failure が 1 つでもある版の数（同じ (pr, sha) の失敗は 1 と数える。無ければ 0）
--
-- 前提:
--   1. 版と指摘の件数は review_rounds ビュー（migrations/0025_repository.sql）から読む。版ごとの Pullfrog のレビューは
--      いちばん後に出た数えたもの（parsed が NULL でない）1 つだけ。issue が NULL の版（Issue に結べない PR）は除く。
--   2. blocking_count・nonblocking_count は近い値。本文の頭の要約の行を数えるので、1 行に 2 つの指摘がまとまるとずれる。
--   3. 版の大きさは pull_request の出来事で分かったときだけ入る。NULL を 0 にせず（COALESCE しない）、分かった版の数を並べる。
--   4. 直しの回は runs の job = 'fix' の回を数える（版の数 − 1 は人の push でも増えるので使わない）。
--   5. CI の失敗は check_results の name = 'check' AND app_slug = 'github-actions' AND conclusion = 'failure' の行を、
--      pull_requests に repository・pr で結んで Issue を引く（src/flow/core/rules.ts の CI_CHECK_NAMES と github-actions）。
--      PR の無いチェック・Issue に結べない PR のチェックは数えない。
WITH
rounds AS (
  SELECT
    repository,
    issue,
    blocking_count,
    nonblocking_count,
    review_parsed,
    additions,
    deletions,
    changed_files,
    ROW_NUMBER() OVER (
      PARTITION BY repository, issue ORDER BY first_seen_at DESC, pr DESC, seq DESC
    ) AS newest
  FROM review_rounds
  WHERE issue IS NOT NULL
),
revisions AS (
  SELECT
    repository,
    issue,
    COUNT(*) AS revisions,
    SUM(CASE WHEN review_parsed = 1 THEN blocking_count END) AS blocking_total,
    SUM(CASE WHEN review_parsed = 1 THEN nonblocking_count END) AS nonblocking_total,
    SUM(CASE WHEN review_parsed = 1 THEN 1 ELSE 0 END) AS reviewed_revisions,
    SUM(CASE WHEN review_parsed = 0 THEN 1 ELSE 0 END) AS unparsed_reviews,
    SUM(additions) AS additions,
    SUM(deletions) AS deletions,
    SUM(changed_files) AS changed_files,
    COUNT(additions) AS sized_revisions,
    MAX(CASE WHEN newest = 1 THEN additions END) AS last_additions,
    MAX(CASE WHEN newest = 1 THEN deletions END) AS last_deletions,
    MAX(CASE WHEN newest = 1 THEN changed_files END) AS last_changed_files
  FROM rounds
  GROUP BY repository, issue
),
fixes AS (
  SELECT repository, issue, COUNT(*) AS fix_runs
  FROM runs
  WHERE job = 'fix'
  GROUP BY repository, issue
),
ci_failures AS (
  SELECT
    p.repository,
    p.issue,
    COUNT(*) AS ci_failures,
    COUNT(DISTINCT c.pr || ':' || COALESCE(c.sha, '')) AS ci_failed_revisions
  FROM check_results AS c
  JOIN pull_requests AS p ON p.repository = c.repository AND p.pr = c.pr
  WHERE c.name = 'check'
    AND c.app_slug = 'github-actions'
    AND c.conclusion = 'failure'
    AND p.issue IS NOT NULL
  GROUP BY p.repository, p.issue
)
SELECT
  r.repository,
  r.issue,
  r.revisions,
  r.blocking_total,
  r.nonblocking_total,
  r.reviewed_revisions,
  r.unparsed_reviews,
  r.additions,
  r.deletions,
  r.changed_files,
  r.sized_revisions,
  r.last_additions,
  r.last_deletions,
  r.last_changed_files,
  COALESCE(f.fix_runs, 0) AS fix_runs,
  COALESCE(c.ci_failures, 0) AS ci_failures,
  COALESCE(c.ci_failed_revisions, 0) AS ci_failed_revisions
FROM revisions AS r
LEFT JOIN fixes AS f ON f.repository = r.repository AND f.issue = r.issue
LEFT JOIN ci_failures AS c ON c.repository = r.repository AND c.issue = r.issue
ORDER BY r.repository, r.issue;
