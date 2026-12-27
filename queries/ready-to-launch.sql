-- 合図から着手までの時間（next:implement が付いた出来事から、Routine がその Issue の回を取るまで）の中央値
--
-- 何が分かるか:
--   next:implement が付いた出来事（github_events）の受けた時刻から、Routine がその Issue の実装の回を取った
--   （routine_claims の claimed = 1・job = 'implement'）時刻までの時間（レビューの起こし直しの回は結ばない）。合格の線は中央値で 2 分以内（120000 ミリ秒）。
--   あわせて、関門を通ってオーケストレーターが起動を頼んだ（director_actions の fire・reason = 'gate'）時刻までの時間も出す
--   （影の間は着手が起きないので、こちらだけが数字になる）。
--
-- 読み方（1 行だけ返る。記録が 0 件でも 1 行）:
--   ready_events       next:implement が付いた出来事の数
--   launched           その後に着手（回を取った記録）があり、時間が出せた数
--   not_yet_launched   まだ着手の記録が無い数（関門の空き待ち・外された・影・まだ処理中のもの）。時間には数えない
--   median_ms          着手までの時間の中央値（ミリ秒。偶数件のときは真ん中の 2 つの平均）。launched が 0 なら NULL
--   max_ms             着手までのいちばん長かった時間（ミリ秒）
--   requested          その後に関門で起動を頼んだ記録があり、時間が出せた数
--   request_median_ms  起動を頼むまでの時間の中央値（ミリ秒）。requested が 0 なら NULL
--
-- 前提:
--   1. 1 つの出来事には、その時刻以降で、同じ Issue の次の next:implement が付く出来事より前にある、いちばん早い着手・起動の依頼だけを結ぶ。
--      期限切れの出し直しで取った回も、同じ合図の着手として数える（合図からの待ちに、空振りの分も入る）。
--   2. 起動を頼んだ時刻は、オーケストレーターが処理した時刻（processed_at。古い記録で無ければ at）。
--   3. next:implement が付いても番が動かなかった場合（人が直し待ちの間など）は、後の着手に結ばれて長めに出ることがある。
--   4. 始まりは受けた時刻（Worker が受けた時刻）で、GitHub 側でラベルを付けた時刻ではない。Webhook を取りこぼして
--      毎時の突き合わせで直した合図は、github_events に無いので数えない。時刻は UNIX 時刻のミリ秒。
--   5. オーケストレーターが写した next:implement のこだま（github_events.ignored = 'echo'。Issue #70・0015_actor.sql）は数えない。
--      前の設定 GITHUB_WRITE_LOGIN で見分けた行（own = 1。0011_fix_job.sql）も数えない。どちらの列も無かった間の行は、見分けられないので数える。
WITH
-- 1 つのリポジトリだけを見るときは、scope の '*' を 'owner/name' に替える（'*' は全部。Issue #135。docs/design/repositories.md）
scope(pattern) AS (VALUES ('*')),
readies AS (
  SELECT
    repository,
    issue,
    received_at AS ready_at,
    LEAD(received_at) OVER (PARTITION BY repository, issue ORDER BY received_at, rowid) AS next_ready_at
  FROM github_events
  WHERE event = 'issues' AND action = 'labeled' AND label IN ('next:implement', 'status:ready')
    AND repository GLOB (SELECT pattern FROM scope)
    -- オーケストレーターが写した next:implement（リファインメントを終えたとき）は、人の合図ではないので数えない
    -- （ignored は 0015_actor.sql、own は 0011_fix_job.sql で足した列）
    AND COALESCE(ignored, '') <> 'echo'
    AND COALESCE(own, 0) = 0
),
paired AS (
  SELECT
    r.ready_at AS ready_at,
    (
      SELECT MIN(c.received_at)
      FROM routine_claims c
      WHERE c.repository = r.repository
        AND c.issue = r.issue
        AND c.claimed = 1
        AND c.job = 'implement'
        AND c.received_at >= r.ready_at
        AND (r.next_ready_at IS NULL OR c.received_at < r.next_ready_at)
    ) AS claim_at,
    (
      SELECT MIN(COALESCE(a.processed_at, a.at))
      FROM director_actions a
      WHERE a.repository = r.repository
        AND a.issue = r.issue
        AND a.type = 'fire'
        AND a.reason = 'gate'
        AND COALESCE(a.processed_at, a.at) >= r.ready_at
        AND (r.next_ready_at IS NULL OR COALESCE(a.processed_at, a.at) < r.next_ready_at)
    ) AS request_at
  FROM readies r
),
claim_ranked AS (
  SELECT ms, ROW_NUMBER() OVER (ORDER BY ms) AS rn, COUNT(*) OVER () AS n
  FROM (SELECT claim_at - ready_at AS ms FROM paired WHERE claim_at IS NOT NULL)
),
request_ranked AS (
  SELECT ms, ROW_NUMBER() OVER (ORDER BY ms) AS rn, COUNT(*) OVER () AS n
  FROM (SELECT request_at - ready_at AS ms FROM paired WHERE request_at IS NOT NULL)
)
SELECT
  (SELECT COUNT(*) FROM paired) AS ready_events,
  (SELECT COUNT(*) FROM claim_ranked) AS launched,
  (SELECT COUNT(*) FROM paired WHERE claim_at IS NULL) AS not_yet_launched,
  (SELECT AVG(ms) FROM claim_ranked WHERE rn IN ((n + 1) / 2, (n + 2) / 2)) AS median_ms,
  (SELECT MAX(ms) FROM claim_ranked) AS max_ms,
  (SELECT COUNT(*) FROM request_ranked) AS requested,
  (SELECT AVG(ms) FROM request_ranked WHERE rn IN ((n + 1) / 2, (n + 2) / 2)) AS request_median_ms
