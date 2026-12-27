-- 空振りの起動の割合（起動したセッションのうち、その回を取れなかったものの割合）
--
-- 何が分かるか:
--   実装の起動（routine_fire_attempts の job = 'implement' で、result = 'fired' か、結果が分からない NULL）のうち、
--   その回（Issue・回）を取れた /claim（routine_claims の claimed = 1）に結べなかった起動の割合。合格の線は 5% 以下。
--   まだ着手の期限の中にある起動は、空振りかが決まっていないので、割合に入れずに別に数える。
--
-- 読み方（1 行だけ返る。起動が 0 件でも 1 行）:
--   fires          判定の済んだ実装の起動の数（同じ回で 2 回起動したら 2。結果の分からない試みも起動に数える）
--   empty_fires    空振りの数。回ごとに「起動の数 − 取れた回なら 1」の合計（2 回起動して 1 つが取れたら 1 つが空振り）
--   unknown_fires  fires のうち、結果の分からない試み（/fire を呼んだ後、結果をオーケストレーターに渡す前に受け手が落ちたもの）の数
--   open_fires     まだ着手の期限の中にある起動の数（割合に入れない）
--   empty_ratio    empty_fires / fires（0 から 1。fires が 0 のときは NULL）
--
-- 前提:
--   1. 起動と着手を、Issue と回の番号で 1 対 1 に結ぶ（時刻の幅では当てない）。
--   2. 「まだ着手の期限の中」は、その回が取られておらず、最後に /fire を呼んだ後に、その Issue の番の移りが無く、
--      最後に呼んでから 15 分（着手までの期限。src/flow/core/rules.ts の START_DEADLINE_MS）たっていないもの。
--      流した時刻は SQLite の now（UTC）を使う。
--   3. 結果の分からない試みは、起動したとみなす（落ちる前に /fire が起動していたかは分からない。空振りは多めに出る）。
--   4. 影の間は /fire を呼ばないので、起動は 0 件で、割合は NULL。影の間に「頼むはずだった」起動は
--      director_actions の fire にあるが、着手が起きないので、この割合には入れない。
--   5. rereview の起動は数えない（外の番の起こし直しで、回を取らないこともある仕事のため）。
WITH
-- 1 つのリポジトリだけを見るときは、scope の '*' を 'owner/name' に替える（'*' は全部。Issue #135。docs/design/repositories.md）
scope(pattern) AS (VALUES ('*')),
launches AS (
  SELECT
    repository,
    issue,
    run,
    COUNT(*) AS fires,
    SUM(result IS NULL) AS unknown,
    MAX(called_at) AS last_called_at
  FROM routine_fire_attempts
  WHERE job = 'implement' AND (result = 'fired' OR result IS NULL) AND repository GLOB (SELECT pattern FROM scope)
  GROUP BY repository, issue, run
),
claimed AS (
  SELECT
    l.*,
    EXISTS (
      SELECT 1
      FROM routine_claims c
      WHERE c.repository = l.repository AND c.issue = l.issue AND c.run = l.run AND c.claimed = 1 AND c.job = 'implement'
    ) AS claimed
  FROM launches l
),
judged AS (
  SELECT
    fires,
    unknown,
    claimed,
    (
      claimed = 0
      AND NOT EXISTS (
        SELECT 1
        FROM turn_transitions t
        WHERE t.repository = claimed.repository AND t.issue = claimed.issue
          AND COALESCE(t.processed_at, t.at) > claimed.last_called_at
      )
      AND CAST(strftime('%s', 'now') AS INTEGER) * 1000 - last_called_at < 15 * 60 * 1000
    ) AS open
  FROM claimed
)
SELECT
  COALESCE(SUM(CASE WHEN open = 0 THEN fires END), 0) AS fires,
  COALESCE(SUM(CASE WHEN open = 0 THEN fires - claimed END), 0) AS empty_fires,
  COALESCE(SUM(CASE WHEN open = 0 THEN unknown END), 0) AS unknown_fires,
  COALESCE(SUM(CASE WHEN open = 1 THEN fires END), 0) AS open_fires,
  CASE
    WHEN COALESCE(SUM(CASE WHEN open = 0 THEN fires END), 0) = 0 THEN NULL
    ELSE SUM(CASE WHEN open = 0 THEN fires - claimed END) * 1.0
      / SUM(CASE WHEN open = 0 THEN fires END)
  END AS empty_ratio
FROM judged
