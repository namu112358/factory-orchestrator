-- 今の姿を読んで決める形の影（Issue #133。docs/plan-shadow.md）の食い違いを数える。
-- 読めた見直し（outcome が ok）のうち、plan の状態の名前（phase）と、今の決まりの状態（rule_phase）の組ごとの数。
-- 同じ組で、ステータスを書くことに出した数（status_differs）も並べる。
SELECT
  repository,
  rule_phase,
  phase,
  agree,
  COUNT(*) AS reviews,
  COUNT(DISTINCT issue) AS issues,
  SUM(status_differs) AS status_writes,
  SUM(api_calls) AS api_calls
FROM plan_shadow
WHERE outcome = 'ok'
GROUP BY repository, rule_phase, phase, agree
ORDER BY repository, agree, reviews DESC;

-- 見直しの合図ごとの、食い違いの割合と GitHub を読んだ回数（1 回の見直しの平均）
-- SELECT cause, COUNT(*) AS reviews, AVG(agree) AS agree_ratio, AVG(api_calls) AS calls_per_review
-- FROM plan_shadow WHERE outcome = 'ok' GROUP BY cause ORDER BY reviews DESC;

-- 今のステータスの分類と、statusOf の分類の食い違い
-- SELECT status_category, want_category, COUNT(*) AS reviews
-- FROM plan_shadow WHERE outcome = 'ok' AND want_category IS NOT NULL
-- GROUP BY status_category, want_category ORDER BY reviews DESC;
