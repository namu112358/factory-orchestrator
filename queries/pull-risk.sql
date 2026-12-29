-- PR の危なさの判定が、今の判定（チェック risk）とどれだけ合っているか（pull_risk_runs。migrations/0065_pull_risk_runs.sql）
--
-- 何が分かるか:
--   1. 判定をこちらに切り替えてよいか。軽く外した数（lighter が 1）が、人の確認を通らずに入るようになる PR の数。
--   2. Claude API に聞いた回数と、かかった費用。全部の行を足すと、残っている記録の合計になる。
--
-- 読み方（1 行 = リポジトリ・今の判定・こちらの判定の組。件数の多い順）:
--   current      今の判定。failure（critical か severe）・neutral（moderate）・success（minor）。比べられる判定が無ければ NULL
--   level        こちらの判定。判定できていなければ NULL（source も NULL）
--   source       routine（Routine が読んで決めた）・claude（Claude API が読んで決めた）・rule（読ませずに決めた）・kept（前の commit の段のまま）
--   commits      判定した commit の数
--   pulls        その PR の数
--   lighter      こちらのほうが軽ければ 1
--   runs         Claude API に聞く判定を始めた回数（聞き直しも数える）
--   cost_micros  Claude API の費用（100 万分の 1 ドル。答えが届かなかった分は入らない）
--   examples     PR の番号の例（新しい順に、多くて 5 つ）
--
-- 前提:
--   1. 今の判定のジョブ（risk-classify）が落ちた commit は、比べられないものに入れる（current が NULL）。そのときのチェック risk の failure は、判定でなく「判定できなかった」。
--   2. 今の判定が、中身を読まずに決めた手順（依存の更新など）で決めた PR も混ざる。食い違ったら、チェックの要約を見る。
--   3. 前に、こちらの側の上限で聞かなかった commit（result が daily-cap・pull-cap。今は残さない）は、level が NULL の行に入る。cost_micros には、前の版が残した多めの見積もりも混ざる。
--   4. 今の判定は人がラベルを外すと下がるが、こちらは下がらない（kept のまま）。
WITH current AS (
  SELECT repository, sha, conclusion,
    ROW_NUMBER() OVER (PARTITION BY repository, sha ORDER BY completed_at DESC, id DESC) AS nth
  FROM check_results
  WHERE name = 'risk' AND conclusion IN ('success', 'neutral', 'failure')
),
job AS (
  SELECT repository, sha, conclusion,
    ROW_NUMBER() OVER (PARTITION BY repository, sha ORDER BY completed_at DESC, id DESC) AS nth
  FROM check_results
  WHERE name = 'risk-classify' AND app_slug = 'github-actions'
    AND conclusion IN ('success', 'failure', 'timed_out')
),
pairs AS (
  SELECT r.repository, r.pr, c.conclusion AS current, r.level, r.source, r.runs, r.cost_micros,
    CASE c.conclusion WHEN 'failure' THEN 2 WHEN 'neutral' THEN 1 ELSE 0 END
      > CASE r.level WHEN 'minor' THEN 0 WHEN 'moderate' THEN 1 ELSE 2 END AS lighter,
    DENSE_RANK() OVER (
      PARTITION BY r.repository, c.conclusion, r.level, r.source ORDER BY r.pr DESC
    ) AS nth,
    ROW_NUMBER() OVER (
      PARTITION BY r.repository, c.conclusion, r.level, r.source, r.pr ORDER BY r.updated_at DESC
    ) AS nth_of_pr
  FROM pull_risk_runs AS r
  LEFT JOIN job AS j ON j.repository = r.repository AND j.sha = r.sha AND j.nth = 1
    AND j.conclusion = 'success'
  LEFT JOIN current AS c ON c.repository = j.repository AND c.sha = j.sha AND c.nth = 1
)
SELECT
  repository,
  current,
  level,
  source,
  COUNT(*) AS commits,
  COUNT(DISTINCT pr) AS pulls,
  MAX(lighter) AS lighter,
  SUM(runs) AS runs,
  SUM(cost_micros) AS cost_micros,
  group_concat(CASE WHEN nth <= 5 AND nth_of_pr = 1 THEN '#' || pr END, ' ') AS examples
FROM pairs
GROUP BY repository, current, level, source
ORDER BY repository, commits DESC, current, level;
