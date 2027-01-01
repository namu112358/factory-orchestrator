-- 第三者役の判定を、別の AI が見直した結果の、週ごとの集計（review_thread_reviews。docs/design/worker.md の「見直しの結果の知らせ」）
--
-- 何が分かるか:
--   第三者役がレビューのスレッドを閉じた・閉じなかったのが、妥当だったか。リポジトリをまたいだ合計と、リポジトリごと。
--   判定の基準を直すか、判定を待つ間マージを止めてよいかを決める材料にする。
--
-- 読み方（1 行 = 判定した週・リポジトリ。新しい週から。同じ週は、合計の行が先）:
--   week            判定した週の始まり（日本時間の月曜）
--   repository      'owner/name'。'*' は、その週の全部のリポジトリの合計（scope で絞れば、その分だけの合計）
--   closed_*        閉じた判定（影なら、閉じるはずだった）。open_* は、閉じなかった判定（開けておいたのが妥当だったか）
--     _concluded    結論の出た数（valid・doubtful・unknown の合計）
--     _valid        妥当
--     _doubtful     疑わしい
--     _unknown      判断できない
--     _valid_pct    妥当の割合（%）。分母は _concluded。0 件なら NULL
--   undecided       どの方法でも判定できなかった数（割合に入れない）
--   waiting         まだ結論の出ていない数。0 でない週の割合は、まだ変わる
--   judging_median_minutes  第三者役の判定にかかった時間（対象にしてから判定するまで）の中央値（分）。見直しの時間ではない
--
-- 前提:
--   1. 数え方は Slack の知らせ（src/slack/core/thread-review-week.ts）と同じ。変えるときは両方を直す。違うのは、Slack が期限を過ぎた
--      行を「判定できなかった」に入れるのに対し、ここでは waiting に残すこと。
--   2. 選んだ後に控えが替わったもの（failure が replaced）は、見直しの成否ではないので数えない。
--   3. 見直しの行は、選んでから 90 日で消える（src/reconcile/judgments.ts）ので、それより前の週は出ない。
--   4. 合計の行の中央値は、全部の判定を並べ直したもの（リポジトリごとの中央値の平均ではない）。
WITH
-- 1 つのリポジトリだけを見るときは、scope の '*' を 'owner/name' に替える（'*' は全部。docs/design/repositories.md）
scope(pattern) AS (VALUES ('*')),
reviews AS (
  SELECT
    r.week,
    r.repository,
    r.closed,
    CASE
      WHEN r.conclusion_state = 'concluded' THEN r.conclusion
      WHEN r.state = 'undecided' OR r.conclusion_state = 'undecided' THEN 'undecided'
      ELSE 'waiting'
    END AS outcome,
    r.judged_at - t.found_at AS judging_ms
  FROM review_thread_reviews AS r
  LEFT JOIN review_thread_targets AS t
    ON t.repository = r.repository AND t.thread = r.thread
    AND t.sha = r.sha AND t.last_reply = r.last_reply
  WHERE r.failure IS NOT 'replaced'
    AND r.repository GLOB (SELECT pattern FROM scope)
),
-- 中央値は合計から作れないので、合計の行のために、全部の行を '*' としてもう 1 回数える
grouped AS (
  SELECT week, repository, closed, outcome, judging_ms FROM reviews
  UNION ALL
  SELECT week, '*', closed, outcome, judging_ms FROM reviews
),
ranked AS (
  SELECT
    *,
    ROW_NUMBER() OVER (PARTITION BY week, repository, judging_ms IS NULL ORDER BY judging_ms) AS rank,
    COUNT(*) OVER (PARTITION BY week, repository, judging_ms IS NULL) AS n
  FROM grouped
),
counted AS (
  SELECT
    week,
    repository,
    SUM(closed = 1 AND outcome = 'valid') AS closed_valid,
    SUM(closed = 1 AND outcome = 'doubtful') AS closed_doubtful,
    SUM(closed = 1 AND outcome = 'unknown') AS closed_unknown,
    SUM(closed = 0 AND outcome = 'valid') AS open_valid,
    SUM(closed = 0 AND outcome = 'doubtful') AS open_doubtful,
    SUM(closed = 0 AND outcome = 'unknown') AS open_unknown,
    SUM(outcome = 'undecided') AS undecided,
    SUM(outcome = 'waiting') AS waiting,
    -- judging_ms が NULL の行も順位を持つが、AVG は NULL を数えない
    AVG(CASE WHEN rank IN ((n + 1) / 2, (n + 2) / 2) THEN judging_ms END) AS judging_median_ms
  FROM ranked
  GROUP BY week, repository
)
SELECT
  date(week / 1000, 'unixepoch', '+9 hours') AS week,
  repository,
  closed_valid + closed_doubtful + closed_unknown AS closed_concluded,
  closed_valid,
  closed_doubtful,
  closed_unknown,
  CAST(ROUND(100.0 * closed_valid / NULLIF(closed_valid + closed_doubtful + closed_unknown, 0)) AS INTEGER) AS closed_valid_pct,
  open_valid + open_doubtful + open_unknown AS open_concluded,
  open_valid,
  open_doubtful,
  open_unknown,
  CAST(ROUND(100.0 * open_valid / NULLIF(open_valid + open_doubtful + open_unknown, 0)) AS INTEGER) AS open_valid_pct,
  undecided,
  waiting,
  ROUND(judging_median_ms / 60000.0, 1) AS judging_median_minutes
FROM counted
ORDER BY counted.week DESC, repository <> '*', repository;
